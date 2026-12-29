import test from "node:test";
import assert from "node:assert/strict";
import {listingSample} from "../src/snapshot-listings.mjs";
import {managedMcp} from "../src/worker.mjs";
import {fixture,T,D,H,label,listing} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";
import {catalogue,standard} from "./helpers/listing-catalogue.mjs";

const view="listings",snapshot="daily_snapshot",changes="daily_changes";
const ids=n=>Array.from({length:n},(_,i)=>i+1);
const row=(i,...deals)=>({id:id(i),deals});
const rows=(ms,n=20,missing=false)=>[row(1,standard(1,n,ms)),...missing?[]:[row(2)]];
async function setup(t){
  const f=fixture(t),s=await f.start();
  const results=()=>f.db.sql.prepare("SELECT total_changes() n").get().n;
  const serial=async(method,params,session=s)=>{
    const request=new Request("https://fiction.invalid/mcp",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",method,id:1,params})});
    const before=[f.state.calls.length,results()];
    const body=await (await managedMcp(request,{},session.historyTools())).text();
    assert(Buffer.byteLength(body)<128*1024);
    assert.deepEqual([f.state.calls.length,results()],before);
    return JSON.parse(body);
  };
  const call=(name,args,session)=>serial("tools/call",{name,arguments:args},session);
  async function read(args={},name=snapshot,session){
    const {result,error}=await call(name,args,session);
    assert(!error&&!result.isError,JSON.stringify(error??result.content[0]).slice(0,180));
    assert.equal(result._meta["gameshelf/performance"].requests,0);
    assert.deepEqual(result.structuredContent,JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  async function save(ms,prices,session=s){
    f.state.now=ms;
    f.state.rows=prices;
    return session.collect();
  }
  return {...f,s,call,read,save,serial};
}

test("MCP listings: opt in on snapshot only, all other results keep their meaning",async t=>{
  const h=await setup(t),list=(await h.serial("tools/list",{})).result.tools;
  assert.equal(list.length,18);
  const def=k=>list.find(d=>d.name===k);
  assert.deepEqual(def(snapshot).inputSchema.properties.view.enum,["official","latest","listings"]);
  assert.deepEqual(def(changes).inputSchema.properties.view.enum,["official","latest"]);
  assert(def(snapshot).outputSchema.properties.listingObservation);
  assert(!def(snapshot).outputSchema.required.includes("listingObservation"));
  assert((await h.call(changes,{view})).result.isError);
  assert.equal((await h.read({view})).status,"missing");
  for(const [ms,n] of [[T-D,30],[T,20]])assert.equal((await h.save(ms,rows(ms,n))).status,"published");
  const a=await h.read({view});
  assert.equal(a.official.snapshotId,a.snapshotId);
  assert.deepEqual([a.baselineDate,a.baselineSnapshotId,a.items,a.counts],[null,null,[],null]);
  const b=a.listingObservation;
  assert.deepEqual([b.current.selection,b.previous.selection,b.previous.date],["official","official",label(T-D)]);
  assert.equal(b.items[0].listedDeltaMinor,-1000);
  assert.deepEqual([b.items[1].reason,b.items[1].listedDeltaMinor],["no_offers",null]);
  for(const tool of [snapshot,changes])for(const v of ["latest","official"]){
    const strict=await h.read({view:v},tool);
    assert(!("listingObservation" in strict));
    for(const r of strict.items){
      assert(!r.price||r.price.deltaMinor===null&&r.price.basis==="identity_unknown");
      assert(!r.reminder&&r.purchaseBlocked);
    }
  }
});

for(const a of [true,false])for(const b of [true,false])
test("MCP listings: pinned selection, partial yesterday="+a+", today="+b,async t=>{
  const h=await setup(t);
  for(const [ms,missing,v] of [[T-D,a,40],[T,b,30]]){
    await h.save(ms,rows(ms,v,missing));
    await h.save(ms+H,rows(ms+H,v-5,true));
  }
  const envelope=await h.read({view}),out=envelope.listingObservation;
  assert.equal(envelope.status,b?"partial":"complete");
  assert.deepEqual([out.previous.selection,out.current.selection],
    [a?"latest_partial":"official",b?"latest_partial":"official"]);
  assert.equal(out.items[0].previousListedMinor,a?3500:4000);
  assert.equal(out.items[0].listedDeltaMinor,(b?2500:3000)-(a?3500:4000));
  assert.equal(out.items[1].reason,b?"missing":"no_offers");
  assert.equal(out.items[1].offer,null);
  assert.equal(envelope.snapshotId,(b?envelope.latestAttempt:envelope.official).snapshotId);
  if(b){
    assert.equal(envelope.official,null);
    assert.equal(envelope.latestAttempt.prices.missingInEveryRegisteredAttempt,1);
    assert.deepEqual((await h.read({},changes)).items,[]);
  }
  if(a)assert.equal((await h.read({},changes)).baselineDate,null);
});
test("MCP listings: isolated rows recover without claiming a price change for the hole",async t=>{
  const h=await setup(t);
  await h.save(T-D,rows(T-D,30,true));
  await h.save(T,rows(T,25,true));
  const ok=await h.save(T+H,[...rows(T+H,20,true),row(2,standard(2,15,T+H))]);
  assert.equal(ok.status,"published");
  const r=(await h.read({view})).listingObservation;
  assert.equal(r.items[0].listedDeltaMinor,-1000);
  assert.equal(r.items[1].reason,"previous_missing");
  assert.equal(r.items[1].listedDeltaMinor,null);
});
test("MCP listings: missing yesterday never borrows older official or traverses retention edge",async t=>{
  const h=await setup(t);
  for(const ms of [T-29*D,T-2*D,T])await h.save(ms,rows(ms));
  const now=await h.read({view});
  assert.equal(now.listingObservation.previousUnavailable,"missing");
  assert.equal(now.listingObservation.items[0].listedDeltaMinor,null);
  assert.equal((await h.read({},changes)).daysApart,2);
  const edge=await h.read({view,date:label(T-29*D)});
  assert.equal(edge.listingObservation.previousUnavailable,"outside_window");
  assert.equal((await h.read({view,date:label(T-30*D)})).status,"expired");
});
test("MCP listings: two adjacent Beijing dates a minute apart, historical re-read",async t=>{
  const h=await setup(t),midnight=Date.parse("2036-03-01T00:00:00+08:00");
  await h.save(midnight-30000,rows(midnight-30000,30,true));
  await h.save(midnight+30000,rows(midnight+30000,15,true));
  for(const at of [T,T+D,T+2*D]){
    h.state.now=at;
    const r=(await h.read({view,date:label(T)})).listingObservation;
    assert.equal(r.items[0].listedDeltaMinor,-1500);
    assert.equal(r.previous.date,label(T-D));
  }
});
test("MCP listings: an attempt spanning Beijing midnight cannot supply yesterday",async t=>{
  const h=await setup(t),midnight=Date.parse("2036-03-01T00:00:00+08:00");
  h.state.finish=midnight+1000;
  assert.equal((await h.save(midnight-1000,rows(midnight-1000))).status,"cross_midnight");
  delete h.state.finish;
  await h.save(T,rows(T));
  assert.equal((await h.read({view})).listingObservation.previous,null);
});

for(const [issue,invalid] of Object.entries({
  duplicate:()=>[...rows(T,20,true),row(1)],
  extra:()=>[...rows(T,20,true),row(3)],
  currency:()=>[row(1,{...standard(1,18,T),price:{currency:"USD",amount:18}})],
  invalid:()=>[...rows(T,20,true),{id:id(2),deals:null}]
}))test("MCP listings: last "+issue+" cannot substitute earlier partial",async t=>{
  const h=await setup(t);
  await h.save(T-D,rows(T-D));
  await h.save(T,rows(T,14,true));
  assert.equal((await h.save(T+H,invalid())).status,"partial");
  const b=await h.read({view});
  assert.equal(b.status,"partial");
  assert(!b.listingObservation);
});

test("MCP listings: failed last price batch cannot authorize yesterday or an earlier retry",async t=>{
  const h=await setup(t);
  await h.save(T-D,rows(T-D,33,true));
  h.state.error=503;
  assert.equal((await h.save(T-D+H,rows(T-D+H))).status,"failed");
  delete h.state.error;
  await h.save(T,rows(T));
  const a=(await h.read({view})).listingObservation;
  assert.equal(a.previous,null);
  assert.equal(a.items[0].listedDeltaMinor,null);
});
test("MCP listings: tied partial attempts with different prices reject both",async t=>{
  const h=await setup(t);
  await h.save(T-D,rows(T-D,31));
  await h.save(T,rows(T,20,true));
  await h.save(T,rows(T,21,true));
  assert.equal((await h.read({view})).status,"conflict");
});

test("MCP listings: old formal record needs its real registration before observation",async t=>{
  const h=await setup(t);
  h.set(T-D,[standard(1,40,T-D)]);
  const old=await h.legacy({publish:true});
  await h.save(T,rows(T));
  assert.equal((await h.read({view})).listingObservation.previousUnavailable,"unregistered");
  assert.equal((await h.read({date:label(T-D)})).status,"complete");
  assert.equal((await h.s.register(old)).sequence,1);
  assert.equal((await h.read({view})).listingObservation.items[0].listedDeltaMinor,-2000);
});

test("MCP listings: new approvals cannot inherit yesterday, and cursors pin both heads",async t=>{
  const h=await setup(t);
  await h.save(T-D,rows(T-D));
  await h.save(T,rows(T,20,true));
  const {nextCursor:cursor}=await h.read({view,limit:1});
  assert(cursor);
  const page=await h.read({view,limit:1,cursor});
  assert.equal(page.listingObservation.items[0].reason,"missing");
  assert.equal(page.nextCursor,null);
  assert((await h.call(snapshot,{view:"latest",limit:1,cursor})).result.isError);
  await h.save(T+100,rows(T+100));
  assert((await h.call(snapshot,{view,limit:1,cursor})).result.isError);
  const r=await h.s.switchAccount(h.createProfile());
  assert.equal(r.status,"ok");
  await h.save(T+200,rows(T+200),r.session);
  const b=await h.read({view},snapshot,r.session);
  assert.equal(b.listingObservation.previous,null);
  assert.equal(b.listingObservation.counts.observed,0);
});

test("MCP listings: incomplete catalogue mappings block observation",async t=>{
  const h=await setup(t),p=h.createProfile(),send=p.request;
  const active=await h.s.switchAccount({...p,async request(url,init){
    if(new URL(url).pathname==="/lookup/id/shop/61/v1")return Response.json({"app/1":id(1)});
    return send(url,init);
  }});
  assert.equal(active.status,"ok");
  assert.equal((await h.save(T,rows(T,20,true),active.session)).status,"partial");
  assert(!(await h.read({view},snapshot,active.session)).listingObservation);
});
test("MCP listings: valid explicit strict terms and confirmation stay outside weak observations",async t=>{
  const h=await setup(t);
  for(const [ms,n] of [[T-D,30],[T,20]]){
    const saved=await h.save(ms,[row(1,listing(n,1,{url:standard(11,n,ms).url})),row(2)]);
    h.confirm((await h.s.read(saved)).run);
  }
  const strict=await h.read({},changes);
  assert.equal(strict.items[0].price.deltaMinor,-1000);
  assert.equal(strict.items[0].eligibility.status,"eligible");
  const item=(await h.read({view})).listingObservation.items[0];
  assert.equal(item.listedDeltaMinor,-1000);
  assert(!("eligibility" in item||"reminder" in item));
  assert.deepEqual(await h.read({},changes),strict);
});

test("MCP listings: synthetic standard 95/93, 507 offers and 39 ambiguous, no extra requests",async t=>{
  const h=await setup(t);
  h.state.wishes=ids(95);
  const keys=ids(95).map(id);
  for(const [ms,second] of [[T-D,false],[T,true]]){
    const table=catalogue(keys,ms,second);
    const deals=table.flatMap(g=>g.deals);
    assert.equal(deals.length,507);
    assert.equal(new Set(deals.map(x=>x.shop.id)).size,28);
    assert.equal(deals.filter(x=>x.platforms.length).length,456);
    assert.equal(deals.filter(x=>x.drm.length).length,420);
    assert.equal(deals.filter(x=>x.shop.id===61&&!x.drm.length).length,86);
    assert.equal(deals.filter(x=>x.shop.id===16&&!x.platforms.length).length,36);
    assert.equal((await h.save(ms,table)).status,"partial");
  }
  assert.equal(h.state.calls.filter(k=>k==="/games/prices/v3").length,2);
  for(const v of ["latest",view]){
    let cursor,pages=0;
    const items=[];
    do{
      const r=await h.read({view:v,cursor});
      assert.equal(r.status,"partial");
      assert.equal(r.official,null);
      items.push(...(v===view?r.listingObservation.items:r.items));
      cursor=r.nextCursor;
      pages++;
    }while(cursor);
    assert.equal(pages,26);
    assert.equal(items.length,509);
    if(v==="latest"){
      assert.equal(items.filter(x=>x.price?.status==="confirmed").length,468);
      assert.equal(items.filter(x=>x.price?.status==="conflict").length,39);
      assert.equal(items.filter(x=>x.price?.basis==="identity_unknown").length,507);
      assert(items.every(x=>!x.reminder&&x.purchaseBlocked&&(x.price?.deltaMinor??null)===null));
    }else{
      const offers=items.filter(x=>x.offer);
      assert.equal(offers.filter(x=>x.reason==="observed").length,507);
      assert.equal(new Set(offers.map(x=>x.identity.linkProductId)).size,507);
      assert.equal(offers.filter(x=>x.listedDeltaMinor===0).length,470);
      assert.equal(offers.filter(x=>x.listedDeltaMinor<0).length,19);
      assert.equal(offers.filter(x=>x.listedDeltaMinor>0).length,18);
      assert(items.filter(x=>!x.offer).every(x=>x.reason==="missing"&&x.listedDeltaMinor===null));
    }
  }
});

test("MCP listings: a different market or currency cannot supply the selected sample",async t=>{
  const h=await setup(t);
  const done=await h.save(T,rows(T));
  const {run}=await h.s.read(done);
  const sample=value=>listingSample({run:value,date:label(T),rounds:[{run:value,
    observed:T,end:T,candidate:true,sequence:1}]},T);
  assert.equal(sample(run).selection,"official");
  for(const mismatch of [{market:"US"},{currency:"USD"},{source:"other"}]){
    assert.equal(sample({...run,prices:{...run.prices,...mismatch}}).reason,"incomplete");
    assert.equal(sample({...run,scope:{...run.scope,...mismatch}}).reason,"incomplete");
  }
  assert((await h.call(snapshot,{view,market:"US"})).result.isError);
  assert((await h.call(snapshot,{view,currency:"EUR"})).result.isError);
});

for(const problem of ["missing","failed","repeated"])test("MCP listings: second batch "+problem,async t=>{
  const h=await setup(t),p=h.createProfile(),send=p.request;
  h.state.wishes=ids(201);
  const sizes=[];
  const active=await h.s.switchAccount({...p,async request(url,init){
    if(new URL(url).pathname!=="/games/prices/v3")return send(url,init);
    const keys=JSON.parse(init.body);
    sizes.push(keys.length);
    if(keys.length===1){
      if(problem==="failed")return new Response("",{status:503});
      return Response.json(problem==="repeated"?[row(1)]:[]);
    }
    return Response.json(keys.map((id,i)=>({id,deals:i?[]:[standard(1,20,T)]})));
  }});
  assert.equal(active.status,"ok");
  const done=await h.save(T,[],active.session);
  assert.equal(done.status,problem==="failed"?"failed":"partial");
  assert.deepEqual(sizes,[200,1]);
  const r=await h.read({view},snapshot,active.session);
  if(problem==="missing"){
    assert.equal(r.listingObservation.counts.games,201);
    assert.equal(r.listingObservation.current.prices.missingGames,1);
    assert.equal(r.listingObservation.items[0].reason,"no_previous_sample");
  }else assert(!r.listingObservation);
});

test("MCP listings: products from different attempts never fill one another's gaps",async t=>{
  const h=await setup(t);
  const both=ms=>[row(1,standard(1,24,ms)),row(2,standard(2,25,ms))];
  await h.save(T-D,both(T-D));
  await h.save(T,[both(T)[0]]);
  await h.save(T+H,[both(T+H)[1]]);
  const r=await h.read({view});
  assert.equal(r.status,"partial");
  assert.equal(r.latestAttempt.prices.missingInEveryRegisteredAttempt,0);
  assert.equal(r.listingObservation.current.prices.unknownGames,1);
  assert.deepEqual(r.listingObservation.items.map(i=>i.listedDeltaMinor),[null,0]);
});

test("MCP listings: yesterday's later registration invalidates a listing cursor",async t=>{
  const h=await setup(t);
  h.set(T-D,[standard(1,34,T-D)],true);
  const unknown=await h.legacy();
  await h.save(T,rows(T));
  const first=await h.read({view,limit:1});
  assert.equal(first.listingObservation.previousUnavailable,"unregistered");
  assert.equal((await h.s.register(unknown)).sequence,1);
  assert((await h.call(snapshot,{view,limit:1,cursor:first.nextCursor})).result.isError);
  const current=await h.read({view});
  assert.equal(current.listingObservation.items[0].listedDeltaMinor,-1400);
});
test("MCP listings: identical subscription terms support only an observation with no grant",async t=>{
  const h=await setup(t);
  h.state.owned=[id(1)];
  for(const [ms,amount] of [[T-D,35],[T,15]]){
    const deal={...standard(1,amount,ms),license:"subscription",voucher:"SPRING",
      renewal:{period:"month",price:{amount:44,currency:"CNY"}},expiry:new Date(T+H).toISOString()};
    await h.save(ms,[row(1,deal),row(2)]);
  }
  const weak=(await h.read({view})).listingObservation.items[0];
  assert.equal(weak.listedDeltaMinor,-2000);
  assert(!("purchaseBlocked" in weak||"reminder" in weak||"eligibility" in weak));
  const strict=(await h.read()).items[0];
  assert.equal(strict.purchaseBlocked,true);
  assert.notEqual(strict.eligibility.status,"eligible");
  assert.equal(strict.price.deltaMinor,null);
  assert.equal(strict.reminder,null);
});

// Same game and shop, two independent products. Only A has a duplicate.
function roundRows(ms,amounts,partial){
  const a=amount=>({...standard(1,amount,ms),regular:{currency:"CNY",amount:100,amountInt:10000},cut:100-amount});
  const b=standard(2,ms<T?45:40,ms);
  return [row(1,...amounts.map(a),b),...partial?[]:[row(2)]];
}

for(const [which,partial,early] of [
  ["today",false,false],["yesterday",false,false],["today",true,true],["yesterday",true,true]
])test("MCP listings: conflicting "+which+" response with "+(partial?"two partial days":"two official days"),async t=>{
  const h=await setup(t);
  for(const ms of [T-D,T]){
    const peer=which===(ms===T?"today":"yesterday");
    if(peer&&early)await h.save(ms-H,roundRows(ms-H,[70,60],true));
    await h.save(ms,roundRows(ms,[ms===T?80:100],partial));
    if(peer&&!early)await h.save(ms+H,roundRows(ms+H,[60,70],false));
  }
  const legacy=await h.read({},changes);
  const first=await h.read({view,limit:1}),all=[];
  let page=first;
  do{
    const w=page.listingObservation;
    assert.deepEqual(w.counts,first.listingObservation.counts);
    all.push(...w.items);
    page=page.nextCursor?await h.read({view,limit:1,cursor:page.nextCursor}):null;
  }while(page);
  const {current,previous,counts}=first.listingObservation;
  for(const r of [current,previous])assert.equal(r.selection,partial?"latest_partial":"official");
  assert.equal(first.status,partial?"partial":"complete");
  if(partial)assert.equal(first.official,null);
  else assert.equal(first.official.snapshotId,current.snapshotId);
  assert.equal(all.length,3);
  const a=all.find(r=>r.offer?.priceMinor===8000);
  assert.equal(a.offer.url,standard(1,80,T).url);
  assert.equal(a.reason,which==="today"?"identity_conflict":"previous_conflict");
  assert.deepEqual([a.previousListedMinor,a.listedDeltaMinor],[null,null]);
  assert.deepEqual([counts.observed,counts.lower,counts.higher,counts.same],[1,1,0,0]);
  assert.equal(all.find(r=>r.offer?.priceMinor===4000).listedDeltaMinor,-500);
  assert(!legacy.counts?.priceDrops&&!legacy.counts?.eligible&&!legacy.counts?.expiring24);
  assert.deepEqual(await h.read({},changes),legacy);
});

test("MCP listings: different rounds can change price, only contradictory duplicates veto a pinned pair",async t=>{
  const h=await setup(t);
  for(const [ms,amounts] of [[T-D,[100]],[T,[80]],[T+H,[70,70]],[T+2*H,[60]]])
    await h.save(ms,roundRows(ms,amounts,ms>T));
  const initial=await h.read({view,limit:1});
  assert.equal(initial.listingObservation.counts.observed,2);
  assert((await h.read({view})).listingObservation.items.some(r=>r.listedDeltaMinor===-2000));
  await h.save(T+3*H,roundRows(T+3*H,[60,70],true));
  assert((await h.call(snapshot,{view,limit:1,cursor:initial.nextCursor})).result.isError);
  const fresh=await h.read({view});
  assert.equal(fresh.snapshotId,initial.snapshotId);
  assert.equal(fresh.listingObservation.counts.observed,1);
  assert.equal(fresh.listingObservation.counts.conflicts,1);
  assert.equal(fresh.listingObservation.items.find(r=>r.offer?.priceMinor===8000).listedDeltaMinor,null);
});
