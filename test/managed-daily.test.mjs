// Only synthetic services, clocks, local SQLite and generated config values.
// These calls go through the repository's default Worker export.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";
import {vault} from "../src/vault.mjs";
import {historyPlan} from "../scripts/history-crons.mjs";
import {fixture,T,D,label,listing} from "./helpers/snapshot-application.mjs";

const start=T-75*60000,minute=60000;
const prices="/games/prices/v3";
const date=n=>label(start+n*D);
const status="snapshot_status",snapshot="daily_snapshot",changes="daily_changes";
const origin="https://fiction.invalid",ctx={access:{aud:"demo"}};
const config={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"fixture",ITAD_API_KEY:"fixture",
  ITAD_CLIENT_ID:"fixture",ITAD_CLIENT_SECRET:"fixture"};

async function install(t){
  const f=fixture(t),{state,db}=f;
  const plan=historyPlan("unit",{HISTORY_MODE:"daily",HISTORY_CRON_WORKER:"unit",
    HISTORY_OTHER_CRONS:'["17 12 * * 1"]'});
  const conn=db.sql;
  const binding={prepare(text){
    const stmt=db.prepare(text);
    return {bind(...args){
      const st=stmt.bind(...args);
      return {...st,async first(k){
        const row=conn.prepare(text).get(...args);
        return k?row?.[k]??null:row??null;
      },async run(){
        const fault=text.startsWith("INSERT INTO snapshot_local_tail_v1 ")?state.interrupt:null;
        if(fault)state.interrupt=null;
        if(fault==="before")throw Error("Temporary store interruption");
        const out=await st.run();
        if(fault==="after")throw Error("Lost acknowledgement");
        return out;
      }};
    }};
  }};
  const env={...plan.vars,DB:binding,ACCESS_TEAM_DOMAIN:"fiction.cloudflareaccess.com",
    ACCESS_AUD:"demo",PUBLIC_ORIGIN:origin,VAULT_KEY:"DemoUnit".repeat(8)};
  const calls=[],sleeps=[];
  t.mock.method(Date,"now",()=>state.now);
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const path=new URL(url).pathname;
    if(path===prices){
      calls.push(state.now);
      if(state.wait)return new Response("",{status:429,headers:{"Retry-After":state.wait}});
    }
    return f.profile.request(url,init);
  });
  t.mock.method(globalThis,"setTimeout",(wake,ms)=>{
    assert(ms>0&&ms<=8*minute);
    sleeps.push(ms);
    state.now+=ms;
    state.resume?.(sleeps.length);
    wake();
  });
  async function save(settings){
    const r=await worker.fetch(new Request(origin+"/save",{method:"POST",
      headers:{Origin:origin,"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams(settings)}),env,ctx);
    assert.equal(r.status,303);
  }
  await save(config);
  await (await vault(env)).write({access:"demo",refresh:"demo",expires:null,client:"fixture"});
  const rows=table=>conn.prepare("SELECT count(*) n FROM snapshot_"+table).get().n;
  const total=()=>conn.prepare("SELECT total_changes() n").get().n;
  const send=(n=0,cron=plan.triggers.crons.at(-1))=>worker.scheduled({scheduledTime:start+n*D,cron},env,{});
  async function collect(n,amount=23){
    f.set(start+n*D,[listing(amount)]);
    const r=await send(n);
    assert.equal(r.outcome,"published",JSON.stringify(r));
    return r;
  }
  async function read(name=status,n){
    const before=[total(),state.calls.length,calls.length];
    const body={jsonrpc:"2.0",method:"tools/call",id:1,
      params:{name,arguments:n===undefined?{}:{date:date(n)}}};
    const reply=await worker.fetch(new Request(origin+"/mcp",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}),env,ctx);
    const {result}=await reply.json();
    assert(result&&!result.isError);
    assert.deepEqual([total(),state.calls.length,calls.length],before);
    return result.structuredContent;
  }
  f.set(start);
  return {env,f,state,conn,rows,calls,sleeps,send,collect,read,save};
}

for(const [kind,seconds] of [["seconds",125],["date",480]])
  test("Daily plan: automatic 429 recovery at the exact "+kind+" deadline",async t=>{
    const {send,state,sleeps,calls,read}=await install(t);
    state.wait=kind==="date"?new Date(start+seconds*1000).toUTCString():String(seconds);
    state.resume=()=>{state.wait=null;};
    const r=await send();
    assert.deepEqual([r.status,r.outcome,r.attempts],["complete","published",2]);
    assert.deepEqual(sleeps,[seconds*1000]);
    assert.deepEqual(calls,[start,start+seconds*1000]);
    assert.equal((await read()).schedule.status,"complete");
    assert.equal((await send()).status,"complete");
    assert.equal(calls.length,2);
  });

test("Daily plan: two transient failures then publication in one invocation",async t=>{
  const {state,send,sleeps,calls,read}=await install(t);
  state.error=503;
  state.resume=n=>{if(n===2)state.error=null;};
  const r=await send();
  assert.equal(r.status,"complete");
  assert.equal(r.attempts,3);
  assert.deepEqual(sleeps,[minute,2*minute]);
  assert.deepEqual(calls,[start,start+minute,start+3*minute]);
  assert.equal((await read()).attempts,3);
});

test("Daily plan: bounded partial retries stop without a false official day",async t=>{
  const {f,send,read,calls,sleeps}=await install(t);
  f.set(start,[listing(12)],true);
  const r=await send();
  assert.deepEqual([r.status,r.attempts,r.outcome],["stopped",3,"partial"]);
  assert.deepEqual(sleeps,[minute,2*minute]);
  assert.equal((await read()).official,null);
  assert.deepEqual((await read(changes)).items,[]);
  assert.equal((await send()).status,"stopped");
  assert.equal(calls.length,3);
});

test("Daily plan: no sleep past the budget, later delivery respects the complete hold",async t=>{
  const {send,state,read,calls,sleeps}=await install(t);
  state.wait="905";
  const r=await send();
  assert.deepEqual([r.status,r.retryAt],["waiting",start+905000]);
  assert.deepEqual(sleeps,[]);
  state.wait=null;
  state.now=r.retryAt-1;
  assert.equal((await read()).schedule.status,"waiting");
  assert.equal((await read()).official,null);
  assert.equal(calls.length,1);
  state.now++;
  assert.equal((await send()).status,"complete");
  assert.deepEqual(calls,[start,r.retryAt]);
});

test("Daily plan: a 24 hour plus one second hold also gates the next scheduled invocation",async t=>{
  const {send,state,calls,sleeps}=await install(t);
  state.wait="86401";
  assert.equal((await send()).status,"stopped");
  state.wait=null;
  state.now=start+D;
  assert.equal((await send(1)).status,"complete");
  assert.deepEqual(sleeps,[1000]);
  assert.deepEqual(calls,[start,start+D+1000]);
});

test("Daily plan: a late wake leaves the next attempt for a new delivery",async t=>{
  const {send,state,read,calls}=await install(t);
  state.wait="120";
  state.resume=()=>{state.now=start+8*minute+1;state.wait=null;};
  assert.equal((await send()).status,"due");
  assert.equal((await read()).official,null);
  assert.equal(calls.length,1);
  assert.equal((await send()).status,"complete");
});

test("Daily plan: an unrelated preserved schedule and read mode do no work",async t=>{
  const {env,send,state,sleeps,calls,rows}=await install(t);
  assert.equal((await send(0,"17 12 * * 1")).status,"invalid");
  env.HISTORY_MODE="read";
  assert.equal((await send()).status,"disabled");
  assert.deepEqual([sleeps,calls,state.calls,rows("revisions")],[[],[],[],0]);
});

for(const fk of [0,1])test("Daily plan: expiry removes all three rounds, mappings and blocks, foreign_keys="+fk,async t=>{
  const {collect,state,conn,read,rows,send,calls}=await install(t);
  conn.exec("PRAGMA foreign_keys="+fk);
  state.library=[1];
  state.error=503;
  state.resume=n=>{if(n===2)state.error=null;};
  await collect(0);
  assert.equal(rows("attempts"),3);
  await collect(1);
  const keep=(await read(snapshot)).snapshotId;
  await collect(29);
  assert.equal(rows("retired"),0);
  const v=()=>conn.prepare("SELECT name,value FROM vault ORDER BY name").all();
  const before=v();
  const last=await collect(30,19);
  assert.deepEqual(last.maintenance,{status:"clear",removed:3});
  assert.deepEqual(v(),before);
  assert.equal((await read(snapshot,0)).status,"expired");
  assert.equal((await read(snapshot,1)).snapshotId,keep);
  assert.equal((await read(changes)).mode,"adjacent");
  assert.equal((await read()).schedule.maintenance.status,"clear");
  for(const n of ["official","attempts","blocks","evidence","evidence_days","local_library","retired"])assert.equal(rows(n),3,n);
  assert.equal(conn.prepare("SELECT edits FROM snapshot_active_revision").get().edits,0);
  assert.deepEqual(conn.prepare("PRAGMA foreign_key_check").all(),[]);
  const count=calls.length;
  assert.equal((await send(30)).maintenance.removed,0);
  assert.equal(calls.length,count);
  assert.equal(rows("retired"),3);
});

for(const when of ["before","after"])test("Daily plan: resume a maintenance interruption "+when+" the atomic write",async t=>{
  const {collect,state,rows,send,read,calls}=await install(t);
  await collect(0);
  state.interrupt=when;
  const v=await collect(30);
  assert.equal(v.maintenance.status,"review");
  const now=await read();
  assert(now.official);
  assert.equal(now.schedule.maintenance.status,when==="before"?"review":"clear");
  assert.equal(rows("retired"),when==="before"?0:1);
  const seen=calls.length;
  const again=await send(30);
  assert.equal(again.maintenance.status,"clear");
  assert.equal(again.maintenance.removed,when==="before"?1:0);
  assert.equal(rows("retired"),1);
  assert.equal(rows("official"),1);
  assert.equal(calls.length,seen);
  assert.equal((await read(snapshot)).snapshotId,now.official.snapshotId);
});

test("Daily plan: four-tail maintenance budget resumes from the oldest remaining day",async t=>{
  const {collect,read,rows,send,calls}=await install(t);
  for(let i=0;i<6;i++)await collect(i);
  assert.deepEqual((await collect(34)).maintenance,{status:"pending",removed:4});
  assert.equal((await read()).schedule.maintenance.status,"pending");
  const n=calls.length;
  assert.deepEqual((await send(34)).maintenance,{status:"clear",removed:1});
  assert.equal((await read(snapshot,5)).status,"complete");
  assert.equal(rows("retired"),5);
  assert.equal(calls.length,n);
});

test("Daily plan: expiration never assumes ownership of a detached calendar",async t=>{
  const {collect,save,rows,read}=await install(t);
  await collect(0);
  await save({STEAM_ID64:"76561190000000001"});
  await collect(1);
  assert.equal((await read(snapshot,0)).status,"missing");
  await collect(31);
  assert.equal(rows("retired"),1);
  assert.equal(rows("official"),2);
  assert.equal((await read(snapshot,1)).status,"expired");
});

test("Daily plan: waiting still permits maintenance and cannot cancel a provider hold",async t=>{
  const {state,collect,send,read,calls,f}=await install(t);
  await collect(0);
  f.set(start+30*D);
  state.wait="1200";
  const r=await send(30);
  assert.equal(r.status,"waiting");
  assert.deepEqual(r.maintenance,{status:"clear",removed:1});
  state.wait=null;
  state.now=r.retryAt-1;
  assert.equal((await read()).official,null);
  assert.equal(calls.length,2);
  state.now++;
  assert.equal((await send(30)).outcome,"published");
  assert.deepEqual(calls,[start,start+30*D,r.retryAt]);
});

test("Daily plan: consecutive floor advances preserve every retained day and the next calendar",async t=>{
  const {send,state,collect,read,rows,conn,save,calls}=await install(t);
  state.library=[1];
  const references=[];
  for(let i=0;i<34;i++){
    const r=await collect(i,45-i);
    assert.equal(r.maintenance.removed,Number(i>=30));
    const s=await read(snapshot);
    references.push(s.snapshotId);
    if(i>=30){
      assert.equal((await read(snapshot,i-30)).status,"expired");
      assert.equal((await read(snapshot,i-29)).snapshotId,references[i-29]);
      assert.equal(conn.prepare("SELECT first_day d FROM snapshot_cleanup_v6").get().d,date(i-29));
      for(const name of ["official","attempts","blocks","evidence","local_library"])assert.equal(rows(name),30);
      const change=await read(changes);
      assert.deepEqual([change.snapshotId,change.baselineSnapshotId,change.mode],
        [s.snapshotId,references[i-1],"adjacent"]);
    }
  }
  const n=calls.length;
  for(let i=4;i<34;i++)assert.equal((await read(snapshot,i)).snapshotId,references[i]);
  assert.equal((await send(33)).maintenance.removed,0);
  assert.equal(calls.length,n);
  assert.equal(rows("retired"),4);
  await save({STEAM_ID64:"76561190000000004"});
  assert.equal((await read(snapshot,33)).status,"missing");
  await collect(34);
  assert.equal((await read(changes)).mode,"no_baseline");
  assert.equal(rows("retired"),4);
  t.diagnostic(JSON.stringify({published:35,retainedAndRead:30,expired:4,switch:true}));
});

test("Daily plan: a switch during a wait does not resume under a different account",async t=>{
  const {state,send,save,calls,read}=await install(t);
  let switching;
  state.wait="122";
  const wait=t.mock.method(globalThis,"setTimeout",(wake,ms)=>{
    switching=save({STEAM_ID64:"76561190000000003"}).then(()=>{
      state.wait=null;state.now+=ms;wake();
    });
  });
  const r=await send();
  await switching;
  assert.equal(wait.mock.callCount(),1);
  assert.equal(r.status,"account_changed");
  assert.equal(calls.length,1);
  assert.equal((await read()).status,"missing");
});
