import test from "node:test";
import assert from "node:assert/strict";
import {fixture,T,D,H,R,label,listing,detailed,item,facts} from "./helpers/snapshot-application.mjs";
import {snapshotCron} from "../src/snapshot-schedule-local.mjs";

const minute=60000,slot=T-75*minute,date=label(T);
const event=(scheduledTime=slot)=>({cron:"45 0 * * *",scheduledTime});
const enabled=session=>session.scheduler({enabled:true});
const rounds=async(session,d=date)=>{
  const page=await session.list({date:d});
  assert.equal(page.status,"ok");
  return page.items;
};
const price=async(session,d=date)=>{
  const data=await session.official({date:d});
  assert.equal(data.status,"ok");
  return data.run.prices.games[0].offers[0]?.priceMinor;
};
async function start(t,override){
  const s=fixture(t);
  s.set(slot);
  const {profile,state}=s;
  const source=override?{...profile,request:async(url,init)=>{
    const path=new URL(url).pathname;
    return await override(path,state,init)??profile.request(url,init);
  }}:profile;
  async function open(){
    const result=await s.app(s.db.second()).open(source);
    assert.equal(result.status,"ok");
    return result.session;
  }
  const result=await s.app().create(source);
  assert.equal(result.status,"ok");
  const {session}=result;
  return {...s,open,session,job:enabled(session)};
}

test("clock: opt in locally, accept only the exact 00:45 UTC slot and never dispatch early",async t=>{
  const {state,job,session}=await start(t);
  assert.equal(snapshotCron,"45 0 * * *");
  assert.equal(new Date(slot).toISOString(),"2036-03-01T00:45:00.000Z");
  for(const opt of [undefined,{}, {enabled:"true"},{enabled:false}]){
    const off=session.scheduler(opt);
    assert.deepEqual(await off.scheduled(event()),{status:"disabled"});
    assert.deepEqual(await off.status(),{status:"disabled"});
    assert.deepEqual(await off.checkpoint(event()),{status:"disabled"});
  }
  for(const input of [null,{},event("today"),event(slot-1),event(slot+60000),
    {...event(),cron:"45 8 * * *"}])assert.equal((await job.scheduled(input)).status,"invalid");
  state.now=slot-1;
  assert.equal((await job.scheduled(event())).status,"early");
  assert.equal((await job.status()).status,"early");
  state.now=slot;
  assert.deepEqual(await job.status(),{date,scheduledTime:slot,attempts:0,status:"due"});
  assert.equal((await job.scheduled(event(slot-D))).status,"expired");
  assert.deepEqual(state.calls,[]);
  assert.equal((await rounds(session)).length,0);
});

test("clock: a delayed event reports actual times, duplicates after reopening do not sample again",async t=>{
  const {set,state,session,job,open}=await start(t);
  set(slot+14*minute);
  state.finish=slot+15*minute;
  const done=await job.scheduled(event());
  assert.deepEqual(done,{status:"complete",scheduledTime:slot,date,attempts:1,outcome:"published",
    startedAt:slot+14*minute,finishedAt:slot+15*minute,reason:null});
  const calls=state.calls.length;
  assert(calls>0);
  const first=await session.official({date});
  assert.equal(first.run.startedAt,"2036-03-01T00:59:00.000Z");
  assert.equal(first.run.finishedAt,"2036-03-01T01:00:00.000Z");
  const reopened=await open();
  for(const current of [job,enabled(reopened)]){
    assert.deepEqual(await current.status(),done);
    assert.deepEqual(await current.scheduled(event()),done);
  }
  assert.equal(state.calls.length,calls);
  assert.equal((await rounds(reopened)).length,1);
  assert.equal(await price(reopened),2000);
});

test("clock: a partial round waits, then recovers without erasing a seller-specific veto",async t=>{
  const s=await start(t),{session,job,state}=s;
  await s.prior(session);
  s.set(slot,detailed,true);
  const partial=await job.scheduled(event());
  assert.equal(partial.status,"waiting");
  assert.equal(partial.outcome,"partial");
  assert.equal(partial.retryAt,slot+minute);
  assert.equal((await session.official({date})).status,"missing");
  assert.deepEqual(await session.report(),{status:"partial"});
  const n=state.calls.length;
  state.now=partial.retryAt-1;
  assert.deepEqual(await job.scheduled(event()),partial);
  assert.equal(state.calls.length,n);
  s.set(partial.retryAt);
  const done=await enabled(await s.open()).scheduled(event());
  assert.deepEqual([done.status,done.attempts,done.outcome],["complete",2,"published"]);
  s.confirm((await session.official({date})).run);
  state.now=R;
  const r=await session.report();
  assert.equal(r.coverage,"confirmed");
  assert.deepEqual(facts(item(r)),[null,null,"unknown",true]);
  assert.deepEqual(facts(item(r,2)),[-300,"24h","eligible",false]);
  assert.equal(r.inventory.today.partial,1);
  assert.equal(r.inventory.today.complete,1);
});

test("clock: HTTP 503 from prices is bounded to three fresh observations with backoff",async t=>{
  const {job,session,state}=await start(t);
  state.error=503;
  for(const [i,at] of [slot,slot+minute,slot+3*minute].entries()){
    state.now=at;
    const r=await job.scheduled(event());
    assert.equal(r.status,i===2?"stopped":"waiting");
    assert.equal(r.attempts,i+1);
    assert.equal(r.reason,"http_503");
    assert.equal(r.outcome,"failed");
    if(i<2)assert.equal(r.retryAt,at+minute*2**i);
    assert.equal((await session.official({date})).status,"missing");
  }
  state.now=T;
  state.error=null;
  const before=state.calls.length;
  assert.equal((await job.scheduled(event())).status,"stopped");
  assert.equal(state.calls.length,before);
  assert.equal((await rounds(session)).length,3);
  assert.equal((await session.collect()).status,"published");
  assert.equal(await price(session),2000);
});

test("clock: a sealed checkpoint resumes with the original observation after a restart",async t=>{
  const s=await start(t),{session,state,job}=s;
  const sealed=await job.checkpoint(event());
  assert.equal(sealed.status,"sealed");
  const n=state.calls.length;
  assert.equal((await session.official({date})).status,"missing");
  assert.equal((await rounds(session)).length,0);
  s.set(T,[listing(9)]);
  const other=enabled(await s.open());
  assert.deepEqual(await other.checkpoint(event()),sealed);
  const done=await other.scheduled(event());
  assert.equal(done.status,"complete");
  assert.equal(done.finishedAt,slot);
  assert.equal(state.calls.length,n);
  assert.equal(await price(session),2000);
  assert.equal((await rounds(session)).length,1);
});

const prices="/games/prices/v3";
const fault=(type,delay)=>new Response("",{status:type,headers:delay?{"Retry-After":String(delay)}:{}});
const barrier=()=>{
  const entered=Promise.withResolvers(),finished=Promise.withResolvers();
  return {wait:entered.promise,release:finished.resolve,async pause(){entered.resolve();await finished.promise;}};
};

test("clock: concurrent dispatchers share one acquisition while the 09:00 status only observes",async t=>{
  const s=await start(t),{job,session,state}=s,other=enabled(await s.open());
  const gate=barrier();
  s.set(slot+14*minute);
  state.onPrices=gate.pause;
  const running=job.scheduled(event());
  await gate.wait;
  state.now=slot+15*minute;
  const n=state.calls.length;
  const observed=await other.status();
  assert.equal(observed.status,"running");
  assert.equal(observed.leaseUntil,slot+19*minute);
  assert.deepEqual(await other.scheduled(event()),observed);
  assert.equal((await session.official({date})).status,"missing");
  assert.equal(state.calls.length,n);
  gate.release();
  const first=await running;
  assert.equal(first.status,"complete");
  assert.deepEqual(await other.status(),first);
  assert.equal((await rounds(session)).length,1);
});

test("clock: two simultaneous cold starts claim only one work ticket",async t=>{
  const s=await start(t),other=enabled(await s.open());
  const results=await Promise.all([s.job.scheduled(event()),other.scheduled(event())]);
  assert(results.every(r=>["running","complete"].includes(r.status)));
  assert(results.some(r=>r.status==="complete"));
  assert.equal(s.state.calls.filter(x=>x===prices).length,1);
  assert.equal((await rounds(s.session)).length,1);
});

test("clock: exactly five minutes admits one replacement, a late first response cannot append",async t=>{
  const gate=barrier();
  let started=0;
  const s=await start(t,async path=>{
    if(path===prices&&++started===1)await gate.pause();
  });
  const {session,state,job}=s,other=enabled(await s.open());
  const late=job.scheduled(event());
  await gate.wait;
  state.now=slot+5*minute-1;
  assert.equal((await other.scheduled(event())).status,"running");
  s.set(slot+5*minute,[listing(24)]);
  assert.equal((await other.status()).status,"recoverable");
  const winner=await other.scheduled(event());
  assert.deepEqual([winner.status,winner.attempts],["complete",2]);
  s.set(T,[listing(3)]);
  gate.release();
  assert.deepEqual(await late,{status:"superseded"});
  assert.equal(started,2);
  assert.equal(await price(session),2400);
  assert.equal((await rounds(session)).length,1);
  assert.deepEqual(await job.status(),winner);
});

test("clock: two continuations of the same encrypted capture converge on a single history entry",async t=>{
  const s=await start(t),other=enabled(await s.open());
  assert.equal((await s.job.checkpoint(event())).status,"sealed");
  const count=s.state.calls.length;
  const [a,b]=await Promise.all([s.job.scheduled(event()),other.scheduled(event())]);
  assert.equal(a.status,"complete");
  assert.deepEqual(a,b);
  assert.equal(s.state.calls.length,count);
  assert.equal((await rounds(s.session)).length,1);
});

test("clock: no silent replacement of a manual daily winner on a scheduled retry",async t=>{
  const s=await start(t),{session,state,job}=s;
  await s.prior(session);
  s.set(slot);
  state.error=502;
  assert.equal((await job.scheduled(event())).status,"waiting");
  state.error=0;
  s.set(slot+10,[listing(38)]);
  const manual=await session.collect();
  assert.equal(manual.status,"published");
  s.set(slot+minute,[listing(25)]);
  const retry=await job.scheduled(event());
  assert.deepEqual([retry.status,retry.outcome,retry.attempts],["complete","additional",2]);
  assert.deepEqual((await session.read(manual)).run,(await session.official({date})).run);
  assert.equal(await price(session),3800);
  state.now=R;
  assert.equal(item(await session.report()).price.deltaMinor,-200);
  assert.equal(item(await session.report({view:"latest"})).price.deltaMinor,-1500);
  assert.deepEqual(await job.scheduled(event()),retry);
  assert.equal((await rounds(session)).length,3);
});

test("clock: paused packet arriving after a manual win retains its earlier sample time",async t=>{
  const s=await start(t),{session,job}=s;
  await s.prior(session);
  s.set(slot,[listing(18)]);
  assert.equal((await job.checkpoint(event())).status,"sealed");
  s.set(T,[listing(39)]);
  assert.equal((await session.collect()).status,"published");
  s.state.now=R;
  assert.equal((await job.scheduled(event())).outcome,"additional");
  assert.equal(await price(session),3900);
  for(const view of ["latest","official"])assert.equal(item(await session.report({view})).price.deltaMinor,-100);
});

test("clock: 429 retry-after survives a reopened connection and exact eligibility boundary",async t=>{
  let n=0;
  const s=await start(t,path=>path===prices&&++n===1?fault(429,125):undefined);
  const limited=await s.job.scheduled(event());
  assert.deepEqual([limited.status,limited.reason,limited.retryAt],["waiting","http_429",slot+125000]);
  const job=enabled(await s.open());
  s.state.now=limited.retryAt-1;
  assert.deepEqual(await job.scheduled(event()),limited);
  assert.equal(n,1);
  s.state.now++;
  assert.equal((await job.scheduled(event())).status,"complete");
  assert.equal(n,2);
  const older=(await rounds(s.session))[1];
  const first=await s.session.read({date,reference:older.reference});
  assert.equal(first.run.diagnostics.maxRetryAfterSeconds,125);
  assert.equal(first.candidate,false);
});

test("clock: late rate limit defers tomorrow's slot without backfilling yesterday",async t=>{
  let n=0;
  const s=await start(t,path=>path===prices&&++n===1?fault(429,86400):undefined);
  s.state.now=slot+minute;
  const original=await s.job.scheduled(event());
  assert.equal(original.status,"stopped");
  s.state.now=slot+D;
  assert.equal((await s.job.scheduled(event())).status,"expired");
  const deferred=await s.job.scheduled(event(slot+D));
  assert.deepEqual([deferred.status,deferred.attempts,deferred.reason,deferred.retryAt],
    ["waiting",0,"cooldown",slot+D+minute]);
  assert.equal(n,1);
  s.state.now+=minute;
  assert.equal((await s.job.scheduled(event(slot+D))).status,"complete");
  assert.equal((await s.session.official({date})).status,"missing");
  assert.equal(await price(s.session,label(slot+D)),2000);
  assert.equal(n,2);
});

for(const status of [400,401,403])test("clock: HTTP "+status+" receives no scheduled whole-run retry",async t=>{
  const s=await start(t);
  s.state.error=status;
  const first=await s.job.scheduled(event());
  assert.deepEqual([first.status,first.reason,first.outcome],["stopped","http_"+status,"failed"]);
  const calls=s.state.calls.length;
  s.state.now=R;
  assert.deepEqual(await s.job.scheduled(event()),first);
  assert.equal(s.state.calls.length,calls);
  assert.equal((await s.session.official({date})).status,"missing");
});

for(const kind of ["timeout","connection"])test("clock: transient "+kind+" is retried once the local service responds",async t=>{
  let count=0;
  const s=await start(t,path=>{
    if(path===prices&&++count===1)throw kind==="timeout"?new DOMException("slow","TimeoutError"):Error("offline");
  });
  const first=await s.job.scheduled(event());
  assert.equal(first.status,"waiting");
  assert.equal(first.reason,kind);
  s.state.now=first.retryAt;
  assert.equal((await s.job.scheduled(event())).status,"complete");
  assert.equal(count,2);
  assert.equal((await rounds(s.session)).length,2);
});

test("clock: restartRequired discards an incomplete reply and allows a single restart",async t=>{
  const s=await start(t,path=>path===prices?Response.json({restartRequired:true}):undefined);
  const a=await s.job.scheduled(event());
  assert.deepEqual([a.status,a.reason],["waiting","restart_required"]);
  s.state.now=a.retryAt;
  const b=await s.job.scheduled(event());
  assert.deepEqual([b.status,b.reason,b.attempts],["stopped","restart_required",2]);
  s.state.now=R;
  assert.deepEqual(await s.job.scheduled(event()),b);
  assert.equal((await rounds(s.session)).length,2);
  assert.equal((await s.session.official({date})).status,"missing");
});

test("clock: an interrupted local subscription lookup consumes its slot and can recover",async t=>{
  const s=fixture(t);
  s.set(slot);
  let n=0;
  const {session}=await s.app().create({...s.profile,subscriptions:scope=>{
    if(++n===1)throw Error("synthetic service unavailable");
    return s.profile.subscriptions(scope);
  }});
  const job=enabled(session),a=await job.scheduled(event());
  assert.deepEqual([a.status,a.reason,a.attempts],["waiting","collection",1]);
  assert.equal((await rounds(session)).length,0);
  s.state.now=a.retryAt;
  const b=await job.scheduled(event());
  assert.deepEqual([b.status,b.attempts],["complete",2]);
  assert.equal((await rounds(session)).length,1);
});

test("clock: crossing Beijing midnight records a diagnostic only on the starting day",async t=>{
  const s=await start(t);
  const midnight=Date.parse("2036-03-02T00:00:00+08:00");
  s.state.now=midnight-1;
  s.state.finish=midnight;
  const result=await s.job.scheduled(event());
  assert.deepEqual([result.status,result.outcome,result.date],["stopped","cross_midnight",date]);
  assert.equal((await rounds(s.session)).length,1);
  assert.equal((await s.session.official({date})).status,"missing");
  assert.equal((await rounds(s.session,label(midnight))).length,0);
  assert.equal((await s.job.scheduled(event())).status,"expired");
  s.state.finish=undefined;
  s.state.now=slot+D;
  assert.equal((await s.job.scheduled(event(slot+D))).outcome,"published");
  assert.deepEqual(await s.session.report(),{status:"missing"});
});

test("clock: no previous-day or premature retry even at the Beijing year boundary",async t=>{
  const s=await start(t);
  const yearSlot=Date.parse("2036-12-31T00:45:00Z");
  s.set(yearSlot);
  assert.equal((await s.job.checkpoint(event(yearSlot))).status,"sealed");
  s.state.now=Date.parse("2036-12-31T16:00:00Z");
  assert.equal((await s.job.scheduled(event(yearSlot))).status,"expired");
  assert.equal((await s.job.scheduled(event(yearSlot+D))).status,"early");
  assert.equal((await s.session.official({date:"2036-12-31"})).status,"missing");
  s.set(yearSlot+D,[listing(22)]);
  assert.equal((await s.job.scheduled(event(yearSlot+D))).status,"complete");
  assert.equal((await rounds(s.session,"2037-01-01")).length,1);
  assert.deepEqual(await s.session.report(),{status:"missing"});
});

test("clock: another connection switches profiles during collection, only the active session may finish",async t=>{
  const s=await start(t),gate=barrier(),other=await s.open();
  s.state.onPrices=gate.pause;
  const late=s.job.scheduled(event());
  await gate.wait;
  const {session}=await other.switchAccount(s.createProfile());
  s.state.onPrices=undefined;
  gate.release();
  assert.deepEqual(await late,{status:"account_changed"});
  assert.equal((await s.job.status()).status,"account_changed");
  assert.equal((await rounds(session)).length,0);
  assert.equal((await enabled(session).scheduled(event())).status,"complete");
  assert.equal((await rounds(session)).length,1);
});

test("clock: A to B to A never resumes a retired profile's saved work",async t=>{
  const s=await start(t);
  assert.equal((await s.job.checkpoint(event())).status,"sealed");
  const {session:b}=await s.session.switchAccount(s.createProfile());
  assert.equal((await s.job.scheduled(event())).status,"account_changed");
  s.set(T,[listing(17)]);
  assert.equal((await enabled(b).scheduled(event())).status,"complete");
  const {session:a}=await b.switchAccount(s.createProfile());
  assert.equal((await enabled(a).status()).status,"due");
  assert.equal((await rounds(a)).length,0);
  s.set(T+minute,[listing(11)]);
  assert.equal((await enabled(a).scheduled(event())).status,"complete");
  assert.equal(await price(a),1100);
  assert.equal((await rounds(a)).length,1);
});

test("clock: injected local waits drive a complete recovery and keep the original event",async t=>{
  const s=await start(t),delivered=event(),wakes=[];
  s.state.error=503;
  const driver=s.session.scheduler({enabled:true,waitForRetry:async instant=>{
    wakes.push(instant);
    delivered.scheduledTime+=D;
    s.state.now=instant;
    if(wakes.length===2)s.state.error=null;
  }});
  const end=await driver.scheduled(delivered);
  assert.deepEqual(wakes,[slot+minute,slot+3*minute]);
  assert.deepEqual([end.date,end.scheduledTime,end.status,end.attempts,end.startedAt],
    [date,slot,"complete",3,slot+3*minute]);
  assert.equal((await rounds(s.session)).length,3);
  assert.equal(s.state.calls.filter(route=>route===prices).length,3);
  assert.equal(s.state.calls.filter(route=>route.includes("lookup")).length,1);
});

test("clock: an interrupted host wait is resumed on a later delivery without losing the deadline",async t=>{
  const s=await start(t);
  s.state.error=503;
  const pending=await s.session.scheduler({enabled:true,waitForRetry:async()=>{throw Error("paused");}})
    .scheduled(event());
  assert.equal(pending.status,"waiting");
  const n=s.state.calls.length,other=await s.open();
  const early=other.scheduler({enabled:true,waitForRetry:async ms=>{s.state.now=ms-1;}});
  assert.deepEqual(await early.scheduled(event()),pending);
  assert.equal(s.state.calls.length,n);
  s.state.error=0;
  s.state.now=pending.retryAt;
  const done=await enabled(other).scheduled(event());
  assert.equal(done.status,"complete");
  assert.equal(done.attempts,2);
});

test("clock: the saved packet carries a late 429 forward even when the host pauses before staging",async t=>{
  let calls=0;
  const s=await start(t,path=>path===prices&&++calls===1?fault(429,86400):undefined);
  s.state.now=slot+500;
  const a=await s.job.checkpoint(event());
  assert.equal(a.status,"sealed");
  const next=enabled(await s.open());
  s.state.now=slot+D;
  const wait=await next.scheduled(event(slot+D));
  assert.deepEqual([wait.reason,wait.attempts,wait.retryAt],["cooldown",0,slot+D+500]);
  s.state.now=wait.retryAt;
  assert.equal((await next.scheduled(event(slot+D))).status,"complete");
  assert.equal((await rounds(s.session)).length,0);
  assert.equal(calls,2);
});

test("clock: an old list request returning after takeover cannot admit further batches",async t=>{
  const gate=barrier();
  let requests=0;
  const s=await start(t,async path=>{
    if(path.includes("GetWishlist")&&++requests===1)await gate.pause();
  });
  const late=s.job.scheduled(event());
  await gate.wait;
  s.state.now=slot+5*minute;
  const job=enabled(await s.open());
  assert.equal((await job.scheduled(event())).status,"complete");
  gate.release();
  assert.deepEqual(await late,{status:"superseded"});
  assert.equal(requests,2);
  assert.equal(s.state.calls.filter(path=>path===prices).length,1);
  assert.equal((await rounds(s.session)).length,1);
});

test("clock: prior ownership in an incomplete scheduled attempt survives a subsequent complete one",async t=>{
  const s=await start(t);
  await s.prior(s.session);
  s.set(slot,[listing(22)],true);
  s.state.library=[1];
  const partial=await s.job.scheduled(event());
  assert.equal(partial.outcome,"partial");
  s.state.library=[];
  s.set(partial.retryAt);
  const done=await s.job.scheduled(event());
  assert.equal(done.outcome,"published");
  s.confirm((await s.session.official({date})).run);
  s.state.now=R;
  const r=await s.session.report();
  assert.deepEqual(facts(item(r)),[-2000,"24h","unknown",true]);
  assert.equal(r.inventory.today.registered,2);
});

test("clock: an empty wishlist is a confirmed empty observation with no prices request",async t=>{
  const s=await start(t);
  s.state.wishes=[];
  const done=await s.job.scheduled(event());
  assert.deepEqual([done.status,done.outcome,done.attempts],["complete","published",1]);
  const read=await s.session.official({date});
  assert.equal(read.run.prices.games.length,0);
  assert.equal(s.state.calls.includes(prices),false);
  assert.deepEqual(await s.job.scheduled(event()),done);
});

test("clock: a confirmed no-offer row does not turn into a zero-price promotion",async t=>{
  const s=await start(t);
  await s.prior(s.session);
  s.set(slot,[]);
  // The second game alone drops from 33 to 32.
  s.state.rows[1].deals=[listing(32)];
  assert.equal((await s.job.scheduled(event())).outcome,"published");
  const read=await s.session.official({date});
  assert.equal(read.run.prices.games[0].status,"no_offers");
  s.state.now=R;
  const r=await s.session.report();
  assert.equal(r.status,"ok");
  assert.equal(r.report.counts.priceDrops,1);
  assert.equal(item(r,1,2).price.deltaMinor,-100);
  assert.equal(r.report.counts.eligible,0);
  assert.equal(r.report.entries.some(e=>e.price.listedMinor===0),false);
});

test("clock: no offers and an unchanged sibling give exactly zero price drops",async t=>{
  const s=await start(t);
  await s.prior(s.session);
  s.set(slot,[]);
  assert.equal((await s.job.scheduled(event())).outcome,"published");
  const read=await s.session.official({date});
  assert.equal(read.run.prices.games[0].status,"no_offers");
  s.state.now=R;
  const r=await s.session.report();
  assert.equal(r.status,"ok");
  assert.equal(r.report.counts.priceDrops,0);
  assert.equal(r.report.counts.eligible,0);
  assert.equal(item(r,1,2).price.deltaMinor,0);
  assert.equal(r.report.entries.some(e=>e.price.listedMinor===0),false);
});

test("clock: changing accounts before an interrupted wake never returns a retired waiting status",async t=>{
  const s=await start(t);
  const other=await s.open();
  s.state.error=503;
  let next;
  const driver=s.session.scheduler({enabled:true,waitForRetry:async()=>{
    next=await other.switchAccount(s.createProfile());
    throw Error("host paused");
  }});
  assert.deepEqual(await driver.scheduled(event()),{status:"account_changed"});
  assert.equal(next.status,"ok");
  assert.equal((await enabled(next.session).status()).status,"due");
  assert.equal((await rounds(next.session)).length,0);
});

test("clock: three expired acquisition leases do not become evidence or admit a fourth attempt",async t=>{
  const s=await start(t);
  const pending=[];
  const gates=[];
  for(let i=0;i<3;i++){
    const gate=barrier();
    gates.push(gate);
    s.state.onPrices=gate.pause;
    const current=enabled(await s.open());
    pending.push(current.scheduled(event()));
    await gate.wait;
    s.state.now+=5*minute;
  }
  const idle=await s.job.scheduled(event());
  assert.deepEqual([idle.status,idle.reason,idle.attempts],["stopped","lease_expired",3]);
  for(const gate of gates)gate.release();
  const results=await Promise.all(pending);
  assert.deepEqual(results.map(v=>v.status),["superseded","superseded","superseded"]);
  assert.equal(s.state.calls.filter(route=>route===prices).length,3);
  assert.equal((await s.session.official({date})).status,"missing");
  assert.equal((await rounds(s.session)).length,0);
});

test("clock: scheduled samples share the ordinary 30 Beijing day read window",async t=>{
  const s=await start(t);
  assert.equal((await s.job.scheduled(event())).outcome,"published");
  s.state.now=slot+29*D;
  assert.equal(await price(s.session),2000);
  assert.equal((await s.job.scheduled(event(slot+29*D))).status,"complete");
  s.state.now=slot+30*D;
  assert.equal((await s.session.official({date})).status,"expired");
  assert.equal((await s.job.scheduled(event())).status,"expired");
  assert.equal((await s.job.scheduled(event(slot+30*D))).status,"complete");
  assert.equal((await s.session.official({date})).status,"expired");
  const r=await s.session.report();
  assert.equal(r.coverage,"confirmed");
  assert.equal(r.report.counts.priceDrops,0);
});
