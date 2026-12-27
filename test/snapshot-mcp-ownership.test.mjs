// Two real application publications, in-process fictional sources, HTTP MCP reads.
import test from "node:test";
import assert from "node:assert/strict";
import {managedMcp} from "../src/worker.mjs";
import {fixture,listing,T,D,H,R} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";

const owner="ownership_changed",snapshot="daily_snapshot",changes="daily_changes";
const views=["official","latest"];
const long=(shop=1,extra={})=>listing(25,shop,{expiry:new Date(R+72*H).toISOString(),...extra});
const sparse=(field="drm",shop=1)=>{
  const offer=long(shop);
  delete offer[field];
  return offer;
};

async function scenario(t){
  const s=fixture(t),{state}=s;
  state.wishes=[1];
  const source={collection:[],waitlist:[],copies:[],swap:false};
  const profile={...s.profile,request:async(url,options)=>{
    const path=new URL(url).pathname;
    if(path==="/collection/copies/v1"){
      state.calls.push(path);
      return Response.json(source.copies);
    }
    if(path==="/collection/games/v1"||path==="/waitlist/games/v1"){
      state.calls.push(path);
      return Response.json((path.startsWith("/collection")?source.collection:source.waitlist).map(n=>({id:id(n)})));
    }
    if(source.swap&&path==="/lookup/id/shop/61/v1"){
      state.calls.push(path);
      return Response.json({"app/1":id(2),"app/2":id(1)});
    }
    return s.profile.request(url,options);
  }};
  const opened=await s.app().create(profile);
  assert.equal(opened.status,"ok");
  async function session(){
    const result=await s.app(s.db.second()).open(profile);
    assert.equal(result.status,"ok");
    return result.session;
  }
  async function sample(time,held,quotes=[sparse()],expected="published"){
    state.library=held?[1]:[];
    s.set(time,quotes,state.wishes.length===1);
    const receipt=await (await session()).collect();
    assert.equal(receipt.status,expected);
    return receipt;
  }
  async function read(name,view="official",page={}){
    state.now=R;
    const conn=s.db.second(),writes=()=>conn.sql.prepare("SELECT total_changes() n").get().n;
    const n=state.calls.length,w=writes();
    const reader=(await s.app(conn).open(profile)).session.historyTools();
    const body={jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{view,...page}}};
    const res=await managedMcp(new Request("https://fixture.invalid/mcp",{method:"POST",
      headers:{"content-type":"application/json"},body:JSON.stringify(body)}),{},reader);
    assert.equal(res.status,200);
    const {result}=await res.json();
    assert.equal(result.isError,undefined,result.content[0].text);
    assert.deepEqual(result.structuredContent,JSON.parse(result.content[0].text));
    assert.deepEqual([state.calls.length-n,writes()-w,result._meta["gameshelf/performance"].requests],[0,0,0]);
    return result.structuredContent;
  }
  return {...s,read,sample,session,source};
}

for(const [field,before] of [["drm",false],["platforms",true],["license",false]])
  test("Archive holding: observed library transition without "+field,async t=>{
    const s=await scenario(t);
    await s.sample(T-D,before,[sparse(field)]);
    await s.sample(T,!before,[sparse(field)]);
    for(const view of views)for(const name of [snapshot,changes]){
      const out=await s.read(name,view),[row]=out.items;
      assert.deepEqual([out.counts.changed,out.counts.changedGames,out.counts.items],[1,1,1]);
      assert.deepEqual([out.counts.comparable,out.counts.priceDrops,out.counts.eligible],[0,0,0]);
      assert.deepEqual(row.labels,[owner]);
      assert.equal(row.holding.status,before?"not_found":"in_library");
      assert.equal(row.ownership.relation,"unknown");
      assert.deepEqual([row.price.listedMinor,row.price.deltaMinor,row.reminder,row.purchaseBlocked],[2500,null,null,true]);
    }
  });

test("Archive holding: combine activation, voucher, renewal and library once per offer",async t=>{
  const s=await scenario(t);
  const plan=n=>long(1,{drm:[{id:17+n}],voucher:"Spring"+n,license:"subscription",
    renewal:{period:"month",price:{amount:35+n,currency:"CNY"}}});
  await s.sample(T-D,true,[plan(1)]);
  await s.sample(T,false,[plan(2)]);
  for(const view of views)for(const tool of [snapshot,changes]){
    const out=await s.read(tool,view);
    assert.equal(out.items.length,1);
    const [r]=out.items;
    assert.deepEqual(r.labels.slice().sort(),["activation_changed",owner,"renewal_changed","voucher_changed"]);
    assert.deepEqual([r.price.deltaMinor,r.price.totalDeltaMinor,r.purchaseBlocked],[null,null,true]);
  }
});

test("Archive holding: duplicate rows and three shops count one game across reopened pages",async t=>{
  const s=await scenario(t);
  const a=sparse("drm",1),b=long(2),c=long(3,{voucher:"Spring"});
  await s.sample(T-D,false,[a,b,long(3),a]);
  await s.sample(T,true,[c,b,a,c]);
  for(const view of views){
    const rows=[];
    let cursor;
    do{
      const p=await s.read(changes,view,{limit:1,cursor});
      assert.deepEqual([p.counts.offers,p.counts.changed,p.counts.changedGames,p.counts.items],[3,3,1,3]);
      assert.equal(p.items.length,1);
      rows.push(p.items[0]);
      cursor=p.nextCursor;
      assert(rows.length<=3);
    }while(cursor);
    assert.equal(cursor,null);
    assert.deepEqual(rows.map(r=>r.offer.shopId).sort(),[1,2,3]);
    assert(rows.every(r=>r.labels.filter(x=>x===owner).length===1&&r.purchaseBlocked));
    assert(rows.find(r=>r.offer.shopId===3).labels.includes("voucher_changed"));
    assert.equal(rows.find(r=>r.offer.shopId===2).price.deltaMinor,0);
  }
});

test("Archive holding: absence of live offers never creates a price or reactivates an expired listing",async t=>{
  const s=await scenario(t);
  s.state.wishes=[1,2];
  await s.sample(T-D,false,[]);
  s.set(T,[]);
  s.state.rows[1].deals=[long(1,{expiry:new Date(R).toISOString()})];
  s.state.library=[1,2];
  assert.equal((await (await s.session()).collect()).status,"published");
  const p=await s.read(changes);
  assert.deepEqual([p.counts.changedGames,p.counts.changed,p.counts.priceDrops,p.counts.expiring24],[2,2,0,0]);
  assert.deepEqual(p.items.map(i=>i.state).sort(),["inactive_only","no_offers"]);
  for(const r of p.items){
    assert.deepEqual(r.labels,[owner]);
    assert.deepEqual([r.offer,r.price,r.eligibility,r.reminder,r.purchaseBlocked],[null,null,null,null,true]);
  }
});

test("Archive holding: latest round can differ from the official observation",async t=>{
  const s=await scenario(t);
  await s.sample(T-D,false);
  await s.sample(T,false);
  await s.sample(T+H/2,true,[sparse()],"additional");
  const a=await s.read(changes),b=await s.read(changes,"latest");
  assert.deepEqual(a.items,[]);
  assert.deepEqual(b.items[0].labels,[owner]);
  assert.equal(b.official.snapshotId,a.snapshotId);
  assert.equal(b.baselineSnapshotId,a.baselineSnapshotId);
  assert.notEqual(b.snapshotId,a.snapshotId);
});

test("Archive holding: gap does not assert an adjacent transition",async t=>{
  const s=await scenario(t);
  await s.sample(T-2*D,false);
  await s.sample(T,true);
  const a=await s.read(changes);
  assert.deepEqual([a.mode,a.counts.changedGames,a.items.length],["gap",0,0]);
});

test("Archive holding: unregistered evidence blocks labels until explicit completion",async t=>{
  const s=await scenario(t);
  await s.sample(T-D,false);
  s.set(T-H,[sparse()],true);
  const receipt=await s.legacy();
  await s.sample(T,true);
  const a=await s.read(changes);
  assert.deepEqual([a.historyCoverage,a.counts.changedGames,a.items.length],["unknown",0,0]);
  assert.equal((await (await s.session()).register(receipt)).status,"ok");
  const b=await s.read(changes);
  assert.equal(a.snapshotId,b.snapshotId);
  assert.equal(b.historyCoverage,"confirmed");
  assert.deepEqual(b.items[0].labels,[owner]);
  assert.equal(b.items[0].price.deltaMinor,null);
});

test("Archive holding: an app remapped between two tracked games cannot prove either transition",async t=>{
  const s=await scenario(t);
  s.state.wishes=[1,2];
  await s.sample(T-D,true);
  s.source.swap=true;
  await s.sample(T,true);
  const a=await s.read(snapshot);
  assert.equal(a.items.find(i=>i.gameId===id(1)).holding.status,"not_found");
  assert.equal(a.items.find(i=>i.gameId===id(2)).holding.status,"in_library");
  assert(a.items.every(i=>!i.labels.includes(owner)));
  assert.equal((await s.read(changes)).counts.changedGames,0);
});

for(const when of ["prior","current"])
  test("Archive holding: conflicting "+when+" sources cannot establish a transition",async t=>{
    const s=await scenario(t);
    const tie=async at=>{
      await s.sample(at,true,[long()]);
      s.source.collection=[1];
      await s.sample(at,false,[long()],"additional");
      s.source.collection=[];
    };
    if(when==="prior"){
      await tie(T-D);
      await s.sample(T,false,[long()]);
    }else{
      await s.sample(T-D,false,[long()]);
      await tie(T);
    }
    const a=await s.read(snapshot);
    assert.equal(a.status,"complete");
    assert.equal(a.items[0].holding.status,when==="prior"?"not_found":"conflict");
    assert(!a.items[0].labels.includes(owner));
    assert.equal((await s.read(changes)).counts.changedGames,0);
  });

test("Archive holding: stable membership is silent and a later subscription remains game evidence",async t=>{
  const s=await scenario(t);
  await s.sample(T-D,false);
  await s.sample(T,false);
  assert.deepEqual((await s.read(changes)).items,[]);
  s.state.owned=[id(1)];
  await s.sample(T+H/2,false,[sparse()],"additional");
  const [row]=(await s.read(changes,"latest")).items;
  assert.equal(row.holding.status,"subscription");
  assert.deepEqual(row.labels,[owner]);
  assert.equal(row.ownership.relation,"unknown");
  assert(row.purchaseBlocked);
});

test("Archive holding: incomplete ownership stays unknown on a partial latest observation",async t=>{
  const s=await scenario(t);
  await s.sample(T-D,true);
  await s.sample(T,true);
  s.source.copies=[{game:{id:id(1)}}];
  await s.sample(T+H/2,false,[sparse()],"partial");
  const latest=await s.read(snapshot,"latest");
  assert.equal(latest.status,"partial");
  assert.equal(latest.items[0].holding.status,"unknown");
  assert.deepEqual(latest.items[0].labels,[]);
  assert(latest.items[0].purchaseBlocked);
  assert.deepEqual((await s.read(changes,"latest")).items,[]);
  assert.deepEqual((await s.read(changes)).items,[]);
});

test("Archive holding: a newly tracked game has no prior holding to compare",async t=>{
  const s=await scenario(t);
  await s.sample(T-D,false);
  s.state.wishes=[1,2];
  s.source.collection=[2];
  await s.sample(T,false);
  const out=await s.read(snapshot);
  const row=out.items.find(r=>r.gameId===id(2));
  assert.equal(row.holding.status,"in_collection");
  assert(row.labels.includes("new_game"));
  assert(!row.labels.includes(owner));
  assert(row.purchaseBlocked);
});

test("Archive holding: direct collection evidence survives a missing DRM without changing another game",async t=>{
  const s=await scenario(t);
  s.state.wishes=[1,2];
  await s.sample(T-D,false);
  s.source.collection=[1];
  await s.sample(T,false);
  const out=await s.read(snapshot);
  assert.equal(out.counts.changedGames,1);
  const first=out.items.find(r=>r.gameId===id(1)),second=out.items.find(r=>r.gameId===id(2));
  assert.deepEqual(first.labels,[owner]);
  assert.equal(first.holding.status,"in_collection");
  assert.equal(first.price.deltaMinor,null);
  assert(first.purchaseBlocked);
  assert.deepEqual(second.labels,[]);
  assert.equal(second.price.deltaMinor,0);
});
