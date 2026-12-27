import test from "node:test";
import assert from "node:assert/strict";
import {fixture,T,H,D,label} from "./helpers/snapshot-application.mjs";
import {snapshotApplication} from "../src/snapshot-application.mjs";

const slot=T-75*60000,lease=300000,midnight=Date.parse("2036-03-02T00:00:00+08:00");
const event=(at=slot)=>({cron:"45 0 * * *",scheduledTime:at});
const job=s=>s.scheduler({enabled:true}),prices="/games/prices/v3";
const wait=seconds=>new Response("",{status:429,headers:{"Retry-After":String(seconds)}});
const gate=()=>{
  const entered=Promise.withResolvers(),released=Promise.withResolvers();
  return {entered:entered.promise,release:released.resolve,pause:async()=>{
    entered.resolve();
    await released.promise;
  }};
};

// Normal application and temporary SQLite connections. Advance the service
// clock on reply to distinguish reception, lease checks and packet storage.
async function local(t,intercept){
  const s=fixture(t),calls=[];
  s.set(slot);
  const {state}=s;
  state.tick=0;
  const clock=()=>{const at=state.now;state.now+=state.tick;return at;};
  const profile={...s.profile,request:async(url,init)=>{
    const path=new URL(url).pathname;
    calls.push({path,at:state.now});
    return await intercept(path,state)??s.profile.request(url,init);
  }};
  const app=db=>snapshotApplication(db,{clock,key:"LocalV12".repeat(8)});
  const {session}=await app(s.db).create(profile);
  async function reopen(){
    const result=await app(s.db.second()).open(profile);
    assert.equal(result.status,"ok");
    return result.session;
  }
  async function rounds(at=slot){
    const page=await session.list({date:label(at)});
    assert.equal(page.status,"ok");
    return page.items;
  }
  return {session,reopen,task:job(session),state,calls,rounds,
    official:(at=slot)=>session.official({date:label(at)}),
    quotes:()=>calls.filter(call=>call.path===prices).map(call=>call.at)};
}

for(const cross of [false,true])for(const offset of [-5,0,1]){
  test("cooldown: late receipt "+offset+" ms, "+(cross?"next date":"same date")+" blocks all redeliveries until due",async t=>{
    const start=cross?midnight-lease:slot,arrival=start+lease+offset;
    const seconds=cross?36000:180,due=arrival+seconds*1000,delivery=cross?slot+D:slot;
    let seen=false;
    const s=await local(t,(path,state)=>{
      if(!seen&&path===prices){
        seen=true;
        state.now=arrival;
        state.tick=1;
        return wait(seconds);
      }
    });
    s.state.now=start;
    const first=await s.task.scheduled(event());
    assert.equal(first.status,"superseded");
    s.state.tick=0;
    s.state.now=cross?delivery:slot+lease+100;
    const jobs=[s.task,job(await s.reopen()),job(await s.reopen())];
    const count=s.calls.length;
    assert.equal(count,7);
    for(const time of [s.state.now,due-1]){
      s.state.now=time;
      for(const current of jobs){
        const pre=await current.status();
        assert.deepEqual([pre.status,pre.retryAt,pre.attempts],["waiting",due,cross?0:1]);
        assert.deepEqual(await current.scheduled(event(delivery)),pre);
        assert.deepEqual(await current.checkpoint(event(delivery)),pre);
      }
      assert.equal(s.calls.length,count);
      assert.equal((await s.official(delivery)).status,"missing");
      assert.equal((await s.rounds()).length,0);
    }
    s.state.now=due;
    await Promise.all(jobs.map(j=>j.scheduled(event(delivery))));
    const final=await s.task.status();
    assert.deepEqual([final.status,final.attempts,final.outcome],["complete",cross?1:2,"published"]);
    assert.deepEqual(s.quotes(),[start,due]);
    assert.equal((await s.rounds(delivery)).length,1);
    if(cross)assert.equal((await s.rounds()).length,0);
    const winner=await s.official(delivery);
    assert.equal(winner.run.startedAt,new Date(due).toISOString());
    assert.equal(winner.run.prices.games[0].offers[0].priceMinor,2000);
    const total=s.calls.length;
    assert(total===13||total===14); // The initial connection can reuse its mapping.
    assert.deepEqual(await s.task.scheduled(event(delivery)),final);
    assert.equal(s.calls.length,total);
    t.diagnostic(JSON.stringify({cross,offset,arrival,due,initial:count,total,priceStarts:s.quotes()}));
  });
}

for(const [old,fresh] of [[300,145],[110,300]]){
  test("cooldown: a late "+old+" s notice and a sealed "+fresh+" s notice keep the later deadline",async t=>{
    const delayed=gate();
    let n=0;
    const s=await local(t,async path=>{
      if(path!==prices)return;
      if(++n===1){await delayed.pause();return wait(old);}
      if(n===2)return wait(fresh);
    });
    const first=s.task.scheduled(event());
    await delayed.entered;
    const next=job(await s.reopen());
    s.state.now=slot+lease;
    assert.equal((await next.checkpoint(event())).status,"sealed");
    s.state.now+=1000;
    delayed.release();
    assert.equal((await first).status,"superseded");
    const due=slot+lease+Math.max(old*1000+1000,fresh*1000);
    const resumed=await next.scheduled(event());
    assert.deepEqual([resumed.status,resumed.retryAt,resumed.attempts],["waiting",due,2]);
    const count=s.calls.length;
    s.state.now=due-1;
    assert.deepEqual(await s.task.scheduled(event()),resumed);
    assert.equal(count,s.calls.length);
    assert.equal((await s.rounds()).length,1);
    assert.equal((await s.official()).status,"missing");
    s.state.now=due;
    const end=await next.scheduled(event());
    assert.deepEqual([end.status,end.attempts],["complete",3]);
    assert.deepEqual(s.quotes(),[slot,slot+lease,due]);
    assert.equal((await s.rounds()).length,2);
  });
}

test("cooldown: a late response during takeover stops new batches after already admitted requests",async t=>{
  const original=gate(),mapping=gate();
  let n=0,maps=0;
  const s=await local(t,async path=>{
    if(path===prices&&++n===1){await original.pause();return wait(240);}
    if(path.includes("/lookup/")&&++maps===2)await mapping.pause();
  });
  const old=s.task.scheduled(event());
  await original.entered;
  const other=job(await s.reopen());
  s.state.now=slot+lease;
  const takeover=other.scheduled(event());
  await mapping.entered;
  s.state.now+=10;
  const due=s.state.now+240000,count=s.calls.length;
  assert.equal(count,13);
  original.release();
  assert.equal((await old).status,"superseded");
  mapping.release();
  const result=await takeover;
  assert.deepEqual([result.status,result.reason,result.retryAt,result.attempts],["waiting","cooldown",due,2]);
  assert.deepEqual(s.quotes(),[slot]);
  assert.equal(s.calls.length,count);
  assert.equal((await s.rounds()).length,0);
  assert.equal((await s.official()).status,"missing");
  s.state.now=due;
  assert.equal((await other.scheduled(event())).status,"complete");
  assert.deepEqual(s.quotes(),[slot,due]);
  assert.equal((await s.rounds()).length,1);
});

test("cooldown: settling a completed packet cannot clear the late limit on tomorrow's acquisition",async t=>{
  const old=gate();
  let n=0;
  const s=await local(t,async path=>{
    if(path===prices&&++n===1){await old.pause();return wait(86400);}
  });
  const first=s.task.scheduled(event());
  await old.entered;
  s.state.now+=lease;
  const other=job(await s.reopen());
  assert.equal((await other.checkpoint(event())).status,"sealed");
  old.release();
  assert.equal((await first).status,"superseded");
  assert.equal((await other.scheduled(event())).outcome,"published");
  const prior=await s.official();
  assert.equal(prior.run.startedAt,new Date(slot+lease).toISOString());
  const count=s.calls.length;
  s.state.now=slot+D;
  const delayed=await other.scheduled(event(slot+D));
  assert.deepEqual([delayed.status,delayed.attempts,delayed.retryAt],["waiting",0,slot+D+lease]);
  assert.equal(s.calls.length,count);
  s.state.now=delayed.retryAt;
  assert.equal((await other.scheduled(event(slot+D))).outcome,"published");
  assert.deepEqual(await s.official(),prior);
  assert.deepEqual(s.quotes(),[slot,slot+lease,slot+D+lease]);
});

test("cooldown: an HTTP date on a Steam list is observed before the final lease check",async t=>{
  const due=slot+lease+170000;
  let first=true;
  const s=await local(t,(path,state)=>{
    if(first&&path.includes("GetWishlist")){
      first=false;
      state.now=slot+lease;
      return wait(new Date(due).toUTCString());
    }
  });
  assert.equal((await s.task.scheduled(event())).status,"superseded");
  const count=s.calls.length;
  assert.deepEqual(s.quotes(),[]);
  s.state.now=due-1;
  const next=job(await s.reopen());
  assert.equal((await next.scheduled(event())).retryAt,due);
  assert.equal(s.calls.length,count);
  s.state.now=due;
  assert.equal((await next.scheduled(event())).outcome,"published");
  assert.deepEqual(s.quotes(),[due]);
});

test("cooldown: a retired profile's delayed notice cannot suppress the new profile",async t=>{
  const hold=gate();
  let n=0;
  const s=await local(t,async path=>{
    if(path===prices&&++n===1){await hold.pause();return wait(86400);}
  });
  const old=s.task.scheduled(event());
  await hold.entered;
  const fresh=fixture(t);
  fresh.set(slot);
  const replacement=fresh.profile;
  const next=await (await s.reopen()).switchAccount(replacement);
  assert.equal(next.status,"ok");
  hold.release();
  assert.equal((await old).status,"account_changed");
  const current=job(next.session);
  assert.equal((await current.status()).status,"due");
  const run=await current.scheduled(event());
  assert.equal(run.attempts,1);
  assert.equal(run.status,"complete");
  assert.equal(run.outcome,"published");
});

for(const header of ["0","no interval"]){
  test("cooldown: "+header+" has no future provider deadline after normal lease expiry",async t=>{
    let first=true;
    const s=await local(t,(path,state)=>{
      if(first&&path===prices){first=false;state.now+=lease;return wait(header);}
    });
    assert.equal((await s.task.scheduled(event())).status,"superseded");
    assert.equal((await s.task.status()).status,"recoverable");
    assert.equal((await s.task.scheduled(event())).outcome,"published");
    assert.equal((await s.rounds()).length,1);
  });
}


test("cooldown: a longer old limit survives both sealing and settling the replacement's shorter response",async t=>{
  const one=gate(),two=gate();
  let n=0;
  const s=await local(t,async path=>{
    if(path!==prices)return;
    if(++n===1){await one.pause();return wait(300);}
    if(n===2){await two.pause();return wait(10);}
  });
  const stale=s.task.scheduled(event());
  await one.entered;
  s.state.now+=lease;
  const other=job(await s.reopen());
  const active=other.scheduled(event());
  await two.entered;
  one.release();
  assert.equal((await stale).status,"superseded");
  const due=s.state.now+300000,count=s.calls.length;
  s.state.now+=1000;
  two.release();
  const limit=await active;
  assert.deepEqual([limit.status,limit.retryAt,limit.attempts],["waiting",due,2]);
  assert.equal((await s.rounds()).length,1);
  assert.equal((await s.official()).status,"missing");
  s.state.now=due-1;
  assert.deepEqual(await other.scheduled(event()),limit);
  assert.equal(s.calls.length,count);
  s.state.now++;
  assert.equal((await s.task.scheduled(event())).status,"complete");
  assert.deepEqual(s.quotes(),[slot,slot+lease,due]);
  assert.equal((await s.rounds()).length,2);
});

test("cooldown: an injected wake respects a lost lease and recovers without a second manual delivery",async t=>{
  let n=0;
  const s=await local(t,(path,state)=>{
    if(path===prices&&++n===1){state.now+=lease;return wait(180);}
  });
  assert.equal((await s.task.scheduled(event())).status,"superseded");
  const due=slot+lease+180000,wakes=[];
  const next=(await s.reopen()).scheduler({enabled:true,waitForRetry:async when=>{
    wakes.push(when);
    assert.deepEqual(s.quotes(),[slot]);
    assert.equal((await s.rounds()).length,0);
    s.state.now=when;
  }});
  const completed=await next.scheduled(event());
  assert.deepEqual(wakes,[due]);
  assert.deepEqual(s.quotes(),[slot,due]);
  assert.deepEqual([completed.status,completed.attempts,completed.outcome],["complete",2,"published"]);
  assert.equal((await s.rounds()).length,1);
});
