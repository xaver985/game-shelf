import test from "node:test";
import assert from "node:assert/strict";
import {fixture,T,H,D,label} from "./helpers/snapshot-application.mjs";

const slot=T-75*60000,lease=300000,pricePath="/games/prices/v3";
const event=(scheduledTime=slot)=>({cron:"45 0 * * *",scheduledTime});
const enabled=(s,waitForRetry)=>s.scheduler({enabled:true,waitForRetry});
const limit=value=>new Response("",{status:429,headers:{"Retry-After":String(value)}});
const date=ms=>new Date(ms).toUTCString();

// Only the injected local source can advance the clock during a request.
// Track all source calls, including calls made after reopening the profile.
async function lab(t,reply){
  const f=fixture(t),calls=[],prices=[];
  f.set(slot);
  const profile={...f.profile,request:async(url,init)=>{
    const path=new URL(url).pathname;
    calls.push({path,at:f.state.now});
    if(path===pricePath)prices.push(f.state.now);
    return await reply(path,f.state,prices.length)??f.profile.request(url,init);
  }};
  const created=await f.app().create(profile);
  assert.equal(created.status,"ok");
  const {session}=created;
  async function open(){
    const next=await f.app(f.db.second()).open(profile);
    assert.equal(next.status,"ok");
    return enabled(next.session);
  }
  async function hint(){
    const date=label(slot),page=await session.list({date});
    assert.equal(page.status,"ok");
    assert.equal(page.items.length,1);
    const result=await session.read({date,reference:page.items[0].reference});
    assert.equal(result.status,"ok");
    assert.equal(result.candidate,false);
    return result.run.diagnostics.maxRetryAfterSeconds;
  }
  return {...f,session,open,hint,job:enabled(session),calls,prices,
    official:at=>session.official({date:label(at)})};
}

async function paused(s,at,scheduledTime,due){
  const n=s.calls.length;
  s.state.now=at;
  const job=await s.open(),status=await job.status();
  assert.deepEqual([status.status,status.reason,status.attempts,status.retryAt],["waiting","cooldown",0,due]);
  assert.deepEqual(await s.job.scheduled(event(scheduledTime)),status);
  assert.deepEqual(await job.checkpoint(event(scheduledTime)),status);
  assert.equal((await s.official(at)).status,"missing");
  assert.equal(s.calls.length,n);
}

for(const [name,header,received,due,late=0] of [
  ["one second above the hint",86401,slot,slot+D+1000],
  ["padded seconds", " 00090000 ",slot+543,slot+543+25*H],
  ["exact HTTP date",date(slot+25*H),slot+789,slot+25*H],
  ["one millisecond over a day",date(slot+D+1000),slot+999,slot+D+1000],
  ["legacy RFC 850 date","Sunday, 02-Mar-36 01:45:00 GMT",slot,slot+25*H],
  ["legacy asctime date","Sun Mar  2 01:45:00 2036",slot,slot+25*H],
  ["expired acquisition",90000,slot+lease,slot+lease+25*H],
  ["date after lease",date(slot+26*H),slot+lease+1,slot+26*H],
  ["past the work window",31*86400+1,slot,slot+31*D+1000],
  ["date beyond two windows",date(slot+63*D+H),slot,slot+63*D+H,1],
  ["seconds beyond signed 32 bits",25000*86400+5,slot,slot+25000*D+5000]
]){
  test("deadline: "+name+" survives reopening until the full provider deadline",async t=>{
    const s=await lab(t,(path,state,n)=>{
      if(path===pricePath&&n===1){state.now=received;return limit(header);}
    });
    const first=await s.job.scheduled(event()),lost=received>=slot+lease;
    assert.equal(first.status,lost?"superseded":"stopped");
    assert.equal(s.calls.length,7);
    assert.equal((await s.official(slot)).status,"missing");
    if(lost)assert.deepEqual((await s.session.list({date:label(slot)})).items,[]);
    else assert.equal(await s.hint(),86400);
    const scheduledTime=slot+Math.floor((due-slot)/D)*D;
    const evt=event(scheduledTime);
    await paused(s,slot+D,slot+D,due);
    if(scheduledTime>slot+30*D)await paused(s,slot+30*D,slot+30*D,due);
    await paused(s,due-1,scheduledTime,due);
    assert.deepEqual(s.prices,[slot]);
    const clients=[s.job,await s.open(),await s.open()];
    s.state.now=due+late;
    await Promise.all(clients.map(job=>job.scheduled(evt)));
    const done=await s.job.status();
    assert.deepEqual([done.status,done.outcome,done.attempts,done.startedAt],
      ["complete","published",1,due+late]);
    assert.deepEqual(s.prices,[slot,due+late]);
    const winner=await s.official(due);
    assert.equal(winner.status,"ok");
    assert.equal(winner.run.startedAt,new Date(due+late).toISOString());
    assert.equal(winner.run.prices.games[0].offers[0].priceMinor,2000);
    assert.equal((await s.session.list({date:label(due)})).items.length,1);
    const count=s.calls.length;
    assert.deepEqual(await s.job.scheduled(evt),done);
    assert.equal(s.calls.length,count);
    t.diagnostic(JSON.stringify({name,received,due,first:7,total:count,prices:s.prices,late}));
  });
}

for(const header of ["300000000000","10000000000000","9007199254740992"]){
  test("deadline: "+header+" seconds outside the supported calendar cannot schedule a wake",async t=>{
    const s=await lab(t,(path,state,n)=>path===pricePath&&n===1?limit(header):undefined);
    const first=await s.job.scheduled(event());
    assert.deepEqual([first.status,first.reason,first.retryAt],["stopped","cooldown_out_of_range",null]);
    assert.equal(await s.hint(),86400);
    const count=s.calls.length,wakes=[],task=enabled(s.session,async time=>wakes.push(time));
    for(const delivery of [slot+D,slot+31*D,slot+366*D]){
      s.state.now=delivery;
      const result=await task.scheduled(event(delivery));
      assert.deepEqual([result.status,result.reason,result.retryAt,result.attempts],
        ["waiting","cooldown_out_of_range",null,0]);
      assert.deepEqual(await (await s.open()).status(),result);
      assert.equal((await s.official(delivery)).status,"missing");
    }
    assert.deepEqual(wakes,[]);
    assert.equal(s.calls.length,count);
    const {session}=await s.session.switchAccount(s.createProfile());
    assert.equal((await enabled(session).scheduled(event(s.state.now))).outcome,"published");
  });
}

test("deadline: a sealed response protects later dates without sleeping on yesterday's event",async t=>{
  const s=await lab(t,(path,state,n)=>path===pricePath&&n===1?limit(3*86400+127):undefined);
  const due=slot+3*D+127000,wakes=[];
  const host=enabled(s.session,async time=>{wakes.push(time);s.state.now=time;});
  assert.equal((await s.job.checkpoint(event())).status,"sealed");
  const n=s.calls.length;
  for(const delivery of [slot+D,slot+2*D]){
    s.state.now=delivery;
    const wait=await host.scheduled(event(delivery));
    assert.deepEqual([wait.status,wait.retryAt],["waiting",due]);
    assert.deepEqual(wakes,[]);
    assert.equal(s.calls.length,n);
  }
  s.state.now=slot+3*D;
  const result=await host.scheduled(event(s.state.now));
  assert.deepEqual([result.outcome,result.startedAt],["published",due]);
  assert.deepEqual(wakes,[due]);
  assert.deepEqual(s.prices,[slot,due]);
  assert.equal((await s.session.list({date:label(slot)})).items.length,0);
});

test("deadline: a longer late response extends a sealed takeover without changing the daily winner",async t=>{
  const entered=Promise.withResolvers(),released=Promise.withResolvers();
  const s=await lab(t,async(path,state,n)=>{
    if(path!==pricePath)return;
    if(n===2){entered.resolve();await released.promise;return limit(90000);}
    if(n===3)return limit(90);
  });
  s.state.now=slot-5000;
  assert.equal((await s.session.collect()).status,"published");
  const winner=await s.official(slot);
  s.state.now=slot;
  const pending=s.job.scheduled(event());
  await entered.promise;
  s.state.now+=lease;
  const other=await s.open();
  assert.equal((await other.checkpoint(event())).status,"sealed");
  s.state.now+=500;
  const due=s.state.now+25*H;
  released.resolve();
  assert.equal((await pending).status,"superseded");
  const wait=await other.scheduled(event());
  assert.deepEqual([wait.status,wait.retryAt],["waiting",due]);
  assert.deepEqual(await s.official(slot),winner);
  await paused(s,slot+D,slot+D,due);
  await paused(s,due-1,slot+D,due);
  s.state.now=due;
  assert.equal((await other.scheduled(event(slot+D))).outcome,"published");
  assert.deepEqual(s.prices,[slot-5000,slot,slot+lease,due]);
  assert.deepEqual(await s.official(slot),winner);
});

test("deadline: a long Steam list limit blocks price collection until the exact next-day boundary",async t=>{
  let seen=false;
  const s=await lab(t,path=>{
    if(path.includes("GetWishlist")&&!seen){seen=true;return limit(90000);}
  });
  const due=slot+25*H;
  assert.equal((await s.job.scheduled(event())).status,"stopped");
  assert.equal(await s.hint(),86400);
  await paused(s,slot+D,slot+D,due);
  await paused(s,due-1,slot+D,due);
  assert.deepEqual(s.prices,[]);
  s.state.now=due;
  assert.equal((await (await s.open()).scheduled(event(slot+D))).outcome,"published");
  assert.deepEqual(s.prices,[due]);
});

test("deadline: success with an unrelated header leaves next day's short retry unchanged",async t=>{
  const s=await lab(t,(path,state,n)=>{
    if(path===pricePath&&n===2)return limit(21);
    if(path==="/collection/games/v1")return Response.json([],{headers:{"Retry-After":"90000"}});
  });
  assert.equal((await s.job.scheduled(event())).outcome,"published");
  s.state.now=slot+D;
  const next=event(s.state.now),due=slot+D+60000;
  const retry=await s.job.scheduled(next);
  assert.deepEqual([retry.status,retry.retryAt,retry.attempts],["waiting",due,1]);
  s.state.now=due;
  assert.equal((await s.job.scheduled(next)).outcome,"published");
  assert.deepEqual(s.prices,[slot,slot+D,due]);
});
