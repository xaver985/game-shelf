// In-process HTTP MCP. Every observation uses a fresh synthetic profile
// session on a second local connection, including after a sealed delivery.
import test from "node:test";
import assert from "node:assert/strict";
import {managedMcp} from "../src/worker.mjs";
import {fixture,listing,T,D,H,R,label} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";

const tag="ownership_changed",views=["official","latest"];
const changed=out=>out.items.filter(x=>x.labels.includes(tag)).map(x=>x.gameId);
const offer=(price=25,shop=1,extra={})=>listing(price,shop,{expiry:new Date(R+72*H).toISOString(),...extra});

async function setup(t){
  const s=fixture(t),{state,db}=s;
  let catalog,collection;
  const profile={...s.profile,request:async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==="/lookup/id/shop/61/v1"){
      state.calls.push(path);
      return Response.json(Object.fromEntries(JSON.parse(init.body).map(key=>{
        const app=Number(key.slice(4));
        return [key,id(catalog[app]??app)];
      })));
    }
    if(path==="/waitlist/games/v1"||path==="/collection/games/v1"){
      state.calls.push(path);
      const list=path.startsWith("/waitlist")?[1,2,3]:collection;
      return Response.json(list.map(n=>({id:id(n)})));
    }
    return s.profile.request(url,init);
  }};
  assert.equal((await s.app().create(profile)).status,"ok");
  async function open(conn=db.second()){
    const result=await s.app(conn).open(profile);
    assert.equal(result.status,"ok");
    return result.session;
  }
  function set(at,library,map,{wishes=[],saved=[],subs=[],deals=[],omit}={}){
    catalog=map;
    collection=saved;
    state.now=at;
    state.wishes=wishes;
    state.library=library;
    state.owned=subs.map(id);
    state.rows=[1,2,3].filter(n=>n!==omit).map(n=>({id:id(n),deals}));
  }
  async function sample(at,library,map,data,expect="published"){
    set(at,library,map,data);
    const session=await open(),receipt=await session.collect();
    assert.equal(receipt.status,expect);
    return receipt;
  }
  async function read(name="daily_changes",view="official",date=label(T)){
    state.now=Math.max(state.now,R);
    const n=state.calls.length,conn=db.second();
    const meter=()=>conn.sql.prepare("SELECT total_changes() AS n").get().n;
    assert.equal(meter(),0);
    const reader=(await open(conn)).historyTools();
    const args={name,arguments:{date,view}};
    const body={jsonrpc:"2.0",id:2,method:"tools/call",params:args};
    const res=await managedMcp(new Request("https://fixture.invalid/mcp",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}),{},reader);
    assert.equal(res.status,200);
    const {result}=await res.json();
    assert(!result.isError,result.content[0].text);
    assert.deepEqual([meter(),state.calls.length-n,result._meta["gameshelf/performance"].requests],[0,0,0]);
    const page=result.structuredContent;
    assert.deepEqual(page,JSON.parse(result.content[0].text));
    for(const row of page.items){
      assert.equal(row.labels.length,new Set(row.labels).size);
      assert(row.steamAppIds.every(app=>app<=3));
    }
    return page;
  }
  return {...s,open,set,sample,read};
}

for(const [kind,deals] of [
  ["no offers",[]],["sparse quotes",[offer(25,1,{drm:null})]],
  ["complete quotes",[offer()]],["multiple shops",[offer(),offer(28,2)]]
])test("Library trace: a continuing app with a new catalogue game, "+kind,async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1},{deals});
  await s.sample(T,[41],{41:2},{deals});
  const day=await s.read("daily_snapshot");
  assert.equal(day.historyCoverage,"confirmed");
  assert.deepEqual(day.items.filter(r=>r.holding.status==="in_library").map(r=>r.gameId),
    Array(Math.max(deals.length,1)).fill(id(2)));
  assert.deepEqual(changed(day),[]);
  assert(day.items.every(r=>!r.steamAppIds.length&&r.purchaseBlocked));
  for(const view of views){
    const out=await s.read("daily_changes",view);
    assert.deepEqual([out.counts.changedGames,out.counts.changed,out.items],[0,0,[]]);
  }
});

for(const [kind,before,after,want] of [
  ["enters the tracked catalogue",[41],[41],[]],
  ["new app beside an unrelated continuing title",[44],[41,44],[2]],
  ["actual departure from a larger library",[41,44],[44],[1]],
  ["two genuine movements with unchanged totals",[41,44],[44,42],[1,2]],
  ["remapping plus a separate new app",[41,44],[43,44,41],[3]],
  ["duplicate source rows, different order",[41,44,41],[44,41],[]]
])test("Library trace: "+kind,async t=>{
  const s=await setup(t);
  const prior={41:kind.startsWith("enters")?90:1,44:91};
  await s.sample(T-D,before,prior);
  await s.sample(T,after,{41:2,42:2,43:3,44:91});
  for(const view of views){
    const page=await s.read("daily_changes",view);
    assert.deepEqual(changed(page),want.map(id));
    assert.equal(page.counts.changedGames,want.length);
    for(const row of page.items)assert.deepEqual([row.offer,row.price,row.purchaseBlocked],[null,null,true]);
  }
});

test("Library trace: distinct app IDs still give one real entry per shop",async t=>{
  const s=await setup(t),data={deals:[offer(),offer(32,2,{drm:null})]};
  await s.sample(T-D,[42],{42:9},data);
  await s.sample(T,[43,41,42],{41:1,43:1,42:9},data);
  const page=await s.read();
  assert.deepEqual(changed(page),[id(1),id(1)]);
  assert.deepEqual([page.counts.changedGames,page.counts.changed],[1,2]);
  assert(page.items.every(i=>i.purchaseBlocked&&i.ownership.relation==="unknown"));
});

test("Library trace: a remap does not mask independent collection and subscription evidence",async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1});
  await s.sample(T,[41],{41:2},{saved:[2],subs:[3]});
  const page=await s.read();
  assert.deepEqual(changed(page),[id(2),id(3)]);
  assert(page.items[0].holding.evidence.inCollection);
  assert.equal(page.items[1].holding.status,"subscription");
});

test("Library trace: a remap cannot remove a price drop or authorize a purchase",async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1},{deals:[offer(30)]});
  await s.sample(T,[41],{41:2},{deals:[offer(20)]});
  const page=await s.read();
  assert.deepEqual(changed(page),[]);
  assert.equal(page.counts.priceDrops,3);
  assert(page.items.every(i=>i.price.deltaMinor===-1000&&i.purchaseBlocked));
});

test("Library trace: tied game totals do not prove which app joined",async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1});
  await s.sample(T,[41],{41:2});
  await s.sample(T,[42],{42:2},{},"additional");
  for(const view of views){
    const page=await s.read("daily_snapshot",view);
    assert.equal(page.status,"complete");
    assert.match(page.message,/unknown/);
    assert.deepEqual(changed(page),[]);
  }
});

test("Library trace: only the selected round supplies attribution, not a partial retry",async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1});
  await s.sample(T,[41],{41:2});
  await s.sample(T+H/4,[43],{43:3},{omit:3},"partial");
  await s.sample(T+H/2,[42],{42:2},{},"additional");
  const a=await s.read(),b=await s.read("daily_changes","latest");
  assert.equal(a.attempts,3);
  assert.deepEqual(changed(a),[]);
  assert.deepEqual(changed(b),[id(1),id(2)]);
  assert.notEqual(a.snapshotId,b.snapshotId);
});

for(const replacement of [true,false])
  test("Library trace: restart from a sealed "+(replacement?"replacement":"remapping")+" and deduplicate delivery",async t=>{
    const s=await setup(t);
    await s.sample(T-D,[41],{41:1});
    const slot=T-75*60000,event={cron:"45 0 * * *",scheduledTime:slot};
    s.set(slot,replacement?[42]:[41],{41:2,42:2});
    const job=async()=>(await s.open()).scheduler({enabled:true});
    const ticket=await (await job()).checkpoint(event);
    assert.equal(ticket.status,"sealed");
    const n=s.state.calls.length;
    s.set(T,[43],{43:3});
    const result=await (await job()).scheduled(event);
    assert.equal(result.outcome,"published");
    assert.deepEqual(await (await job()).scheduled(event),result);
    assert.equal(n,s.state.calls.length);
    const page=await s.read();
    assert.deepEqual(changed(page),replacement?[id(1),id(2)]:[]);
    assert.equal(page.attempts,1);
  });

test("Library trace: an ordinary account switch does not lend its mapping to a new profile",async t=>{
  const s=await setup(t);
  await s.sample(T-D,[41],{41:1});
  const next=s.createProfile(),prior=await s.open();
  const opened=await prior.switchAccount(next);
  assert.equal(opened.status,"ok");
  s.state.library=[41];
  s.state.wishes=[1,2];
  s.state.now=T;
  s.state.rows=[1,2].map(n=>({id:id(n),deals:[]}));
  assert.equal((await opened.session.collect()).status,"published");
  const out=await opened.session.historyTools()("daily_changes",{});
  assert.equal(out.baselineDate,null);
  assert.deepEqual(changed(out),[]);
  assert.equal((await prior.official({date:label(T-D)})).status,"account_changed");
});
