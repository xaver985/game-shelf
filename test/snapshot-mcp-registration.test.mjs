// Exercise the archive through normal collection, legacy publication and
// explicit registration. Never edit the evidence table to model a stage.
import test from "node:test";
import assert from "node:assert/strict";
import {fixture,T,D,H,label,listing} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";

const field="missingInEveryRegisteredAttempt",mark="missing_in_every_registered_attempt";
const tools=[["snapshot_status",{}],...["daily_snapshot","daily_changes"].flatMap(name=>
  ["official","latest"].map(view=>[name,{view}]))];

async function check(session,attempts,marked,date){
  const read=session.historyTools();
  let status;
  for(const [name,args] of tools){
    const r=await read(name,{...args,date});
    status??=r;
    assert.equal(r.attempts,attempts);
    assert.equal(r.official?.snapshotId,status.official?.snapshotId);
    assert.equal(r.latestAttempt?.snapshotId,status.latestAttempt?.snapshotId);
    const prices=r.latestAttempt?.prices;
    assert.equal(Object.hasOwn(prices??{},field),marked!==undefined);
    assert.equal(prices?.[field],marked?.length);
    const rows=r.items?.filter(row=>row.issues.includes(mark))??[];
    const want=name==="daily_snapshot"&&args.view==="latest"?marked??[]:[];
    assert.deepEqual(rows.map(row=>row.gameId).sort(),want.map(id));
    assert(rows.every(row=>row.state==="missing"&&row.price===null&&row.offer===null&&
      row.purchaseBlocked&&row.reminder===null));
  }
  return status;
}

test("Registered omissions: a legacy winner counts as an attempt but only joins after registration",async t=>{
  const f=fixture(t),s=await f.start();
  f.set(T-H);
  const old=await f.legacy({publish:true});
  const first=await check(s,1);
  assert.equal(first.historyCoverage,"unknown");
  const ref=first.official.snapshotId;
  for(const [i,at] of [T,T+H].entries()){
    f.set(at,[listing(22-i)],true);
    const saved=await s.collect();
    assert.deepEqual([saved.status,saved.sequence],["partial",i+1]);
    const r=await check(s,i+2,i?[2]:undefined);
    assert.equal(r.historyCoverage,"unknown");
    assert.equal(r.official.snapshotId,ref);
  }
  assert.equal((await s.register(old)).sequence,3);
  assert.equal((await s.register(old)).sequence,3);
  const end=await check(s,3,[]);
  assert.equal(end.official.snapshotId,ref);
  assert.equal(end.historyCoverage,"confirmed");
});

test("Registered omissions: an unregistered latest winner cannot inherit earlier gaps",async t=>{
  const f=fixture(t),s=await f.start();
  for(const at of [T,T+H]){
    f.set(at,[listing(21)],true);
    await s.collect();
  }
  await check(s,2,[2]);
  f.set(T+2*H);
  const old=await f.legacy({publish:true});
  const r=await check(s,3);
  assert.equal(r.official.snapshotId,r.latestAttempt.snapshotId);
  assert.equal((await s.register(old)).sequence,3);
  assert.equal((await check(s,3,[])).official.snapshotId,r.official.snapshotId);
});

for(const reverse of [false,true])test("Registered omissions: registration order, staged only, reverse="+reverse,async t=>{
  const f=fixture(t),s=await f.start();
  f.set(T-H);
  const staged=await f.legacy();
  const partial=[];
  for(const at of [T,T+H]){
    f.set(at,[listing(25)],true);
    partial.push(await f.legacy());
  }
  if(reverse)partial.reverse();
  assert.equal((await s.register(partial[0])).sequence,1);
  await check(s,1);
  assert.equal((await s.register(partial[1])).sequence,2);
  const two=await check(s,2,[2]);
  assert.equal(two.latestAttempt.finishedAt,new Date(T+H).toISOString());
  assert.equal((await s.register(staged)).sequence,3);
  const three=await check(s,3,[]);
  assert.equal(three.latestAttempt.snapshotId,two.latestAttempt.snapshotId);
  assert.equal(three.official,null);
});

test("Registered omissions: intersect requested IDs on this Beijing date and revision only",async t=>{
  const f=fixture(t),s=await f.start();
  f.state.wishes=[1,2,3];
  const collect=async(session,at,n)=>{
    f.set(at);
    f.state.rows=[{id:id(n),deals:[]}];
    assert.equal((await session.collect()).status,"partial");
  };
  const midnight=Date.parse(label(T)+"T00:00:00+08:00");
  for(const at of [midnight-2,midnight-1])await collect(s,at,3);
  await collect(s,midnight,1);
  await check(s,1);
  await check(s,2,[1,2],label(T-D));
  await collect(s,midnight+1,2);
  await check(s,2,[3]);
  const other=await s.switchAccount(f.createProfile());
  assert.equal(other.status,"ok");
  await collect(other.session,midnight+2,2);
  await check(other.session,1);
  await collect(other.session,midnight+3,2);
  await check(other.session,2,[1,3]);
});

test("Registered omissions: a failed price request has no usable latest table",async t=>{
  const f=fixture(t),s=await f.start();
  f.set(T,[listing(25)],true);
  await s.collect();
  f.state.now+=H;
  f.state.error=503;
  assert.equal((await s.collect()).status,"failed");
  const r=await check(s,2);
  assert.equal(r.latestAttempt.prices.failedGames,2);
  f.state.error=null;
  f.state.now+=H;
  await s.collect();
  await check(s,3,[]);
});

test("Registered omissions: assessment conflict also omits the diagnostic",async t=>{
  const f=fixture(t),s=await f.start();
  await f.prior(s);
  for(const price of [30,20]){
    f.set(T,[listing(price)]);
    await s.collect();
  }
  assert.equal((await check(s,2)).status,"conflict");
});
