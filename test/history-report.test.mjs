import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {openLocalHistory} from "../src/snapshot-host-local.mjs";
import {fixture,T,D,H,R,label,listing} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";
import {newClient,options,read} from "./helpers/history-client.mjs";

const day=label(T),yesterday=label(T-D),slot=Date.parse(day+"T08:45:00+08:00");
const event={cron:options.cron,scheduledTime:slot};
const schedule={...options,scheduleEnabled:true};
const status="snapshot_status",snap="daily_snapshot",changes="daily_changes";
const first=v=>v.items.find(i=>i.gameId===id(1)&&i.offer?.shopId===1);

test("Local history: sample configuration adds read tools without dispatching work",async t=>{
  const f=fixture(t);
  await f.start();
  f.state.now=slot;
  const plain=await openLocalHistory(f.app(),f.profile);
  await newClient(plain.reader);
  assert.equal(plain.reader,undefined);
  const bound=await openLocalHistory(f.app(),f.profile,options);
  assert.equal((await bound.scheduled(event)).status,"disabled");
  const v=await read(f,status);
  assert.equal(v.schedule.status,"disabled");
  assert.equal(v.status,"missing");
  assert.equal(f.state.calls.length,0);
  assert.equal(f.db.sql.prepare("SELECT count(*) n FROM snapshot_attempts").get().n,0);
});

test("Local history: a new client pins two official days and reads the same pair after a retry",async t=>{
  const f=fixture(t),session=await f.start();
  await f.prior(session);
  await f.latest(session);
  const previous=await read(f,snap,{date:yesterday}),today=await read(f,snap,{date:day});
  assert.deepEqual([first(previous).price.listedMinor,first(today).price.listedMinor],[4000,2000]);
  assert.equal(previous.items.every(i=>!i.reminder&&i.purchaseBlocked),true);
  f.set(T+2*H,[listing(18)]);
  assert.equal((await session.collect()).status,"additional");
  const v=await read(f,changes,{date:day});
  assert.deepEqual([v.mode,v.daysApart,v.snapshotId,v.baselineSnapshotId],
    ["adjacent",1,today.snapshotId,previous.snapshotId]);
  assert.equal(first(v).price.deltaMinor,-2000);
  const latest=await read(f,changes,{view:"latest"});
  assert.notEqual(latest.snapshotId,today.snapshotId);
  assert.equal(first(latest).price.deltaMinor,-2200);
});

test("Local history: no publication, late completion and a partial retry keep distinct states",async t=>{
  const f=fixture(t),session=await f.start();
  await f.prior(session);
  f.state.now=slot+15*60000;
  assert.equal((await read(f,changes)).status,"missing");
  f.set(T,[listing(30)],true);
  assert.equal((await session.collect()).status,"partial");
  const partial=await read(f,changes);
  assert.deepEqual([partial.status,partial.official,partial.items],["partial",null,[]]);
  f.set(T+H,[listing(30)]);
  assert.equal((await session.collect()).status,"published");
  const base=await read(f,snap);
  assert.equal(first(base).price.deltaMinor,-1000);
  f.set(T+2*H,[listing(10)],true);
  assert.equal((await session.collect()).status,"partial");
  assert.equal((await read(f,snap)).snapshotId,base.snapshotId);
  assert.deepEqual((await read(f,changes,{view:"latest"})).items,[]);
});

test("Local history: a simulated limit persists across new clients and a new delivery",async t=>{
  const f=fixture(t);
  const profile={...f.profile,async request(url,init){
    if(f.state.limited&&new URL(url).pathname==="/games/prices/v3"){
      f.state.calls.push("limited");
      return new Response("",{status:429,headers:{"Retry-After":"1200"}});
    }
    return f.profile.request(url,init);
  }};
  await f.start();
  const deliver=async()=>(await openLocalHistory(f.app(f.db.second()),profile,schedule)).scheduled(event);
  f.set(slot);
  f.state.limited=true;
  const a=await deliver();
  assert.equal(a.status,"waiting");
  const requests=f.state.calls.length;
  f.state.now=slot+15*60000;
  const v=await read(f,status,{},schedule);
  assert.deepEqual([v.official,v.schedule.status,v.schedule.retryAt],[null,"waiting",slot+20*60000]);
  assert.equal((await deliver()).status,"waiting");
  assert.equal(f.state.calls.length,requests);
  f.state.now=v.schedule.retryAt;
  f.state.limited=false;
  assert.equal((await deliver()).status,"complete");
  const finished=await read(f,status,{},schedule);
  assert.equal(finished.official.complete,true);
  const n=f.state.calls.length;
  await deliver();
  assert.equal(f.state.calls.length,n);
});

test("Local history: a price comparison does not imply an entitlement or purchase permission",async t=>{
  const f=fixture(t),session=await f.start();
  await f.prior(session);
  f.state.library=[1];
  f.set(T,[listing(25)]);
  assert.equal((await session.collect()).status,"published");
  f.state.now=R;
  const v=await read(f,changes),i=first(v);
  assert.equal(i.price.deltaMinor,-1500);
  assert.equal(i.holding.status,"in_library");
  assert(i.labels.includes("ownership_changed"));
  assert(i.purchaseBlocked);
  assert.notEqual(i.eligibility.status,"eligible");
});

test("Local history: a skipped Beijing day is a gap without an end-of-sale observation",async t=>{
  const f=fixture(t),session=await f.start();
  f.set(T-2*D,[listing(39)]);
  assert.equal((await session.collect()).status,"published");
  f.set(T,[]);
  assert.equal((await session.collect()).status,"published");
  const v=await read(f,changes),p=await read(f,snap);
  assert.equal(v.mode,"gap");
  assert.equal(v.daysApart,2);
  const item=p.items.find(i=>i.gameId===id(1));
  assert.deepEqual([item.price,item.offer,item.reminder,item.coverage],[null,null,null,"no_offers"]);
  assert(!v.items.some(i=>i.gameId===id(1)));
});

test("Local history: switching the host profile opens a separate empty calendar",async t=>{
  const f=fixture(t),session=await f.start();
  await f.prior(session);
  await f.latest(session);
  const before=await read(f,changes);
  assert.equal(before.mode,"adjacent");
  const next=f.createProfile();
  assert.equal((await session.switchAccount(next)).status,"ok");
  const calls=f.state.calls.length;
  assert.equal((await openLocalHistory(f.app(),f.profile,options)).status,"account_changed");
  const active=await read({...f,profile:next},status);
  assert.deepEqual([active.status,active.official,active.latestAttempt],["missing",null,null]);
  assert.equal(f.state.calls.length,calls);
});

test("Local history: both published reader guides work with a new client",async t=>{
  const f=fixture(t),session=await f.start();
  await f.prior(session);
  await f.latest(session);
  for(const guide of ["README.md","README.zh-CN.md"]){
    const text=readFileSync(new URL("../"+guide,import.meta.url),"utf8");
    const rows=[...text.matchAll(/^\| [^|]+ \| `(snapshot_status|daily_snapshot|daily_changes)` \| `(\{.*?\})` \|$/gm)];
    assert.deepEqual(rows.map(([,name])=>name),[status,snap,changes]);
    for(const [,name,json] of rows){
      const reply=await read(f,name,JSON.parse(json));
      assert.equal(reply.status,"complete");
      assert.equal(reply.date,day);
      if(name===changes)assert.equal(reply.baselineDate,yesterday);
    }
  }
});

test("Local history: a third publication advances the pair without changing the older dates",async t=>{
  const f=fixture(t),session=await f.start();
  const sample=async(time,price)=>{
    f.set(time,[listing(price,1,{expiry:new Date(T+4*D).toISOString()})]);
    assert.equal((await session.collect()).status,"published");
    return read(f,snap);
  };
  const a=await sample(T-D,35);
  const firstDay=await read(f,changes);
  assert.equal(firstDay.mode,"no_baseline");
  assert.equal(firstDay.baselineSnapshotId,null);
  const b=await sample(T,30),second=await read(f,changes);
  const c=await sample(T+D,33),third=await read(f,changes);
  assert.deepEqual([second.snapshotId,second.baselineSnapshotId,first(second).price.deltaMinor],[b.snapshotId,a.snapshotId,-500]);
  assert.deepEqual([third.snapshotId,third.baselineSnapshotId,first(third).price.deltaMinor],[c.snapshotId,b.snapshotId,300]);
  const again=await read(f,changes,{date:day});
  assert.deepEqual([again.snapshotId,again.baselineSnapshotId],[b.snapshotId,a.snapshotId]);
});
