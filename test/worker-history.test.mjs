// Full managed export, synthetic runtime context and in-process sources.
// No application session, history reader, or collector is passed to the Worker.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";
import {vault} from "../src/vault.mjs";
import {fixture,T,D,label,listing} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";

const origin="https://fiction.invalid",slot=T-75*60000,day=label(slot),prior=label(slot-D);
const names=["snapshot_status","daily_snapshot","daily_changes"];
const [status,snap,changes]=names;
const event=ms=>({scheduledTime:ms,cron:"45 0 * * *"});
const pick=r=>r.items.find(v=>v.gameId===id(1));
const settings={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"fiction",ITAD_API_KEY:"fiction",
  ITAD_CLIENT_ID:"fiction-client",ITAD_CLIENT_SECRET:"fiction-application"};

function database(conn){
  return {prepare(q){
    const stmt=conn.prepare(q);
    return {bind(...args){return {...stmt.bind(...args),async first(col){
      const row=conn.sql.prepare(q).get(...args);
      return col?row?.[col]??null:row??null;
    }}}};
  }};
}
async function site(t,{setup=true,expires=null}={}){
  const f=fixture(t),{state}=f;
  const ctx={access:{aud:"local-owner"}};
  const env={DB:database(f.db),ACCESS_TEAM_DOMAIN:"fiction.cloudflareaccess.com",VAULT_KEY:"Fiction7".repeat(8),
    ACCESS_AUD:ctx.access.aud,PUBLIC_ORIGIN:origin,HISTORY_MODE:"daily"};
  const store=await vault(env);
  const count=()=>state.calls.length;
  const total=db=>db.sql.prepare("SELECT total_changes() AS n").get().n;
  t.mock.method(Date,"now",()=>state.now);
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==="/oauth/token/"){
      state.calls.push(path);
      return Response.json({access_token:"fiction-renewed",refresh_token:"fixture-rotation",expires_in:172800});
    }
    if(path==="/games/prices/v3"&&state.wait){
      state.calls.push(path);
      return new Response("",{status:429,headers:{"Retry-After":state.wait}});
    }
    return f.profile.request(url,init);
  });
  const post=(path,values)=>worker.fetch(new Request(origin+path,{method:"POST",
    headers:{Origin:origin,"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams(values)}),env,ctx);
  async function save(values){
    const r=await post("/save",values);
    assert.equal(r.status,303);
  }
  if(setup){
    await save(settings);
    await store.write({access:"fiction-access",refresh:"fiction-refresh",expires,client:settings.ITAD_CLIENT_ID});
  }
  async function client(){
    const conn=f.db.second(),binding={...env,DB:database(conn)};
    let seq=0;
    async function ask(method,params={},note=false){
      const before=total(conn),calls=count();
      const res=await worker.fetch(new Request(origin+"/mcp",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",method,params,...(note?{}:{id:++seq})})}),binding,ctx);
      assert.equal(res.status,note?202:200);
      assert.equal(total(conn),before);
      assert.equal(count(),calls);
      if(note)return;
      const reply=await res.json();
      assert.equal(reply.id,seq);
      return reply;
    }
    const init=await ask("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"History reader",version:"1"}});
    assert.equal(init.result.serverInfo.version,"1.5.3");
    await ask("notifications/initialized",{},true);
    const list=(await ask("tools/list")).result.tools;
    assert(list.every(v=>v.annotations.readOnlyHint&&!v.annotations.destructiveHint));
    return {list,call:(name,args={})=>ask("tools/call",{name,arguments:args})};
  }
  async function read(name,args){
    const c=await client();
    assert.deepEqual(c.list.slice(15).map(x=>x.name),names);
    const {result,error}=await c.call(name,args);
    assert(!error&&!result.isError,result?.content[0].text.slice(0,140));
    assert.equal(result._meta["gameshelf/performance"].requests,0);
    const r=result.structuredContent;
    assert.deepEqual(r,JSON.parse(result.content[0].text));
    assert.deepEqual([r.timeZone,r.market,r.currency],["Asia/Shanghai","CN","CNY"]);
    return r;
  }
  const deliver=(at=slot)=>worker.scheduled(event(at),{...env,DB:database(f.db.second())},{});
  async function publish(at,price){
    f.set(at,[listing(price)]);
    const v=await deliver(at);
    assert.deepEqual([v.status,v.outcome],["complete","published"],JSON.stringify(v));
  }
  return {f,state,env,store,ctx,client,read,deliver,publish,post,save,count};
}

test("Worker history: disabled by default, fresh reads and read-only mode never bootstrap",async t=>{
  const {state,env,store,client,read,deliver,count}=await site(t);
  state.now=slot;
  delete env.HISTORY_MODE;
  const old=await client();
  assert.equal(old.list.length,15);
  for(const name of names)assert.equal((await old.call(name)).error.code,-32602);
  for(const mode of [undefined,"off","read"]){
    env.HISTORY_MODE=mode;
    assert.equal((await deliver()).status,"disabled");
  }
  const available=await client();
  assert.equal(available.list.length,18);
  assert.deepEqual(available.list.slice(0,15),old.list);
  assert.equal((await read(status)).schedule.status,"disabled");
  assert.equal((await read(snap)).status,"missing");
  assert.deepEqual((await read(changes)).items,[]);
  assert.equal((await store.get("config")).historyRevision,undefined);
  assert.equal(count(),0);
});

test("Worker history: two scheduled Beijing dates and four fresh managed clients",async t=>{
  const {read,publish,env,count,deliver}=await site(t);
  await publish(slot-D,40);
  await publish(slot,20);
  const n=count();
  assert(n>0);
  assert.equal((await deliver()).status,"complete");
  const s=await read(status),a=await read(snap,{date:prior}),b=await read(snap,{date:day}),r=await read(changes);
  assert.equal(s.schedule.status,"complete");
  assert.equal(s.official.snapshotId,r.snapshotId);
  assert.equal(b.snapshotId,r.snapshotId);
  assert.equal(a.snapshotId,r.baselineSnapshotId);
  assert.deepEqual([r.baselineDate,r.date,r.mode,r.daysApart],[prior,day,"adjacent",1]);
  assert.deepEqual([pick(a).price.listedMinor,pick(b).price.listedMinor,pick(r).price.deltaMinor],[4000,2000,-2000]);
  assert.equal(pick(r).purchaseBlocked,true);
  env.HISTORY_MODE="read";
  assert.equal((await read(status)).schedule.status,"disabled");
  assert.equal((await read(changes)).baselineSnapshotId,a.snapshotId);
  assert.equal((await deliver()).status,"disabled");
  assert.equal(count(),n);
  t.diagnostic(JSON.stringify({entry:"Worker.fetch",scheduled:true,days:[prior,day],tools:18,
    calls:n,delta:pick(r).price.deltaMinor,referenceMatch:true,readWrites:0,readUpstream:0}));
});

test("Worker history: only the scheduled slot can create an archive",async t=>{
  const {state,env,deliver,count,store,read}=await site(t);
  state.now=slot-1;
  assert.equal((await deliver()).status,"early");
  assert.equal((await read(status)).schedule.status,"early");
  state.now=slot;
  assert.equal((await deliver(slot-D)).status,"expired");
  assert.equal((await worker.scheduled({...event(slot),cron:"0 0 * * *"},env,{})).status,"invalid");
  assert.equal((await deliver(slot-60000)).status,"invalid");
  assert.equal((await read(status)).schedule.status,"due");
  assert.equal((await store.get("config")).historyRevision,undefined);
  assert.equal(count(),0);
});

test("Worker history: incomplete setup does not start acquisition",async t=>{
  const {state,deliver,count,save,store}=await site(t,{setup:false});
  state.now=slot;
  assert.equal((await deliver()).status,"unconfigured");
  await save(settings);
  assert.equal((await deliver()).status,"unconfigured");
  assert.equal((await store.get("config")).historyRevision,undefined);
  assert.equal(count(),0);
});

test("Worker history: an empty day, partial attempt, and confirmed prices do not share a status",async t=>{
  const {f,state,read,publish,count,deliver}=await site(t);
  await publish(slot-D,40);
  f.set(slot,[listing(18)],true);
  assert.equal((await read(status)).status,"missing");
  const retry=await deliver();
  assert.deepEqual([retry.status,retry.outcome],["waiting","partial"]);
  const s=await read(status);
  assert.deepEqual([s.status,s.official,s.latestAttempt.complete],["partial",null,false]);
  assert.equal((await read(snap,{view:"latest"})).status,"partial");
  assert.deepEqual((await read(changes)).items,[]);
  const n=count();
  state.now=retry.retryAt-1;
  assert.equal((await deliver()).status,"waiting");
  assert.equal(count(),n);
  f.set(retry.retryAt,[listing(24)]);
  assert.equal((await deliver()).status,"complete");
  const result=await read(changes);
  assert.equal(result.daysApart,1);
  assert.equal((await read(status)).attempts,2);
  assert.equal(pick(await read(snap)).price.listedMinor,2400);
});

test("Worker history: the report at 09:00 respects a 901 second wait and recovers once",async t=>{
  const {f,state,publish,deliver,count,read}=await site(t);
  await publish(slot-D,30);
  f.set(slot,[listing(18)]);
  state.wait="901";
  const wait=await deliver();
  assert.deepEqual([wait.status,wait.retryAt],["waiting",slot+901000]);
  const n=count();
  state.now=slot+900000;
  assert.equal((await deliver()).status,"waiting");
  const s=await read(status);
  assert.deepEqual([s.official,s.schedule.retryAt],[null,wait.retryAt]);
  assert.deepEqual((await read(changes)).items,[]);
  assert.equal(count(),n);
  state.wait=null;
  state.now=wait.retryAt;
  assert.equal((await deliver()).status,"complete");
  const requests=count();
  assert.equal(pick(await read(changes)).price.deltaMinor,-1200);
  assert.equal((await deliver()).status,"complete");
  assert.equal(count(),requests);
});

test("Worker history: a provider hold continues past the next day's delivery",async t=>{
  const {f,state,read,deliver,count}=await site(t);
  f.set(slot-D,[listing(30)]);
  state.wait="86401";
  await deliver(slot-D);
  const n=count();
  f.set(slot,[listing(23)]);
  state.wait=null;
  const before=await deliver();
  assert.deepEqual([before.status,before.retryAt],["waiting",slot+1000]);
  assert.equal((await read(status)).official,null);
  assert.equal(count(),n);
  state.now+=1000;
  assert.equal((await deliver()).status,"complete");
  assert.equal((await read(changes)).mode,"no_baseline");
});

test("Worker history: normal refresh and a same-account save preserve adjacent references",async t=>{
  const {publish,save,read,state,store}=await site(t,{expires:slot-1000});
  await publish(slot-D,30);
  const y=await read(snap),first=await store.get("config");
  await save({STEAM_ID64:settings.STEAM_ID64});
  const next=await store.get("config");
  assert.notEqual(next.cacheRevision,first.cacheRevision);
  assert.equal(next.historyRevision,first.historyRevision);
  await publish(slot,27);
  assert.equal(state.calls.filter(s=>s==="/oauth/token/").length,1);
  const delta=await read(changes);
  assert.equal(y.snapshotId,delta.baselineSnapshotId);
  assert.equal(pick(delta).price.deltaMinor,-300);
});

test("Worker history: switching Steam IDs, including back while off, isolates calendars",async t=>{
  const {publish,read,save,client,store,env}=await site(t);
  await publish(slot-D,40);
  const old=await read(snap,{limit:1});
  assert(old.nextCursor);
  const a=(await store.get("config")).historyRevision;
  await save({STEAM_ID64:"76561190000000001"});
  const b=(await store.get("config")).historyRevision;
  assert.notEqual(b,a);
  assert.equal((await read(snap)).status,"missing");
  assert.equal((await (await client()).call(snap,{limit:1,cursor:old.nextCursor})).result.isError,true);
  await publish(slot,18);
  assert.equal((await read(changes)).mode,"no_baseline");
  assert.equal((await read(snap,{date:prior})).status,"missing");
  env.HISTORY_MODE="off";
  await save({STEAM_ID64:settings.STEAM_ID64});
  env.HISTORY_MODE="read";
  assert(![a,b].includes((await store.get("config")).historyRevision));
  for(const date of [prior,day])assert.equal((await read(snap,{date})).status,"missing");
});

test("Worker history: a newly connected ITAD account starts an independent date range",async t=>{
  const {publish,read,store,env,ctx,post}=await site(t);
  await publish(slot-D,40);
  const initial=(await store.get("config")).historyRevision;
  // A normal successful setup in the same synthetic host. Never navigate
  // to the provider. Its response is generated by the fixture above.
  const start=await post("/itad/start",{});
  assert.equal(start.status,303);
  const state=new URL(start.headers.get("Location")).searchParams.get("state");
  const back=new URL("/itad/callback",origin);
  back.searchParams.set("state",state);
  back.searchParams.set("code","fiction-confirmation");
  const cookie=start.headers.get("Set-Cookie").split(";")[0];
  const done=await worker.fetch(new Request(back,{headers:{Cookie:cookie}}),env,ctx);
  assert.equal(done.status,303);
  assert.notEqual((await store.get("config")).historyRevision,initial);
  assert.equal((await read(snap)).status,"missing");
  await publish(slot,20);
  assert.equal((await read(changes)).mode,"no_baseline");
});

test("Worker history: complete source with no quote is not a sale ending",async t=>{
  const {f,publish,deliver,read}=await site(t);
  await publish(slot-D,40);
  f.set(slot,[]);
  assert.equal((await deliver()).status,"complete");
  const row=pick(await read(snap));
  assert.deepEqual([row.coverage,row.price,row.reminder,row.purchaseBlocked],["no_offers",null,null,true]);
  assert(!pick(await read(changes)));
});

test("Worker history: fresh clients follow all cursors and separate price from holding",async t=>{
  const {state,publish,read}=await site(t);
  await publish(slot-D,40);
  state.library=[1];
  await publish(slot,20);
  const a=await read(snap,{limit:1});
  const b=await read(snap,{limit:1,cursor:a.nextCursor});
  assert.deepEqual([a.snapshotId,!!a.nextCursor,b.nextCursor],[b.snapshotId,true,null]);
  assert.equal(new Set([...a.items,...b.items].map(x=>x.gameId)).size,2);
  const first=pick(await read(changes));
  assert(first.labels.includes("ownership_changed"));
  assert.deepEqual([first.price.deltaMinor,first.purchaseBlocked,first.reminder],[-2000,true,null]);
});

test("Worker history: gap after a skipped slot cannot assert a daily cut",async t=>{
  const {publish,read}=await site(t);
  await publish(slot-2*D,40);
  await publish(slot,20);
  const v=await read(changes);
  assert.deepEqual([v.mode,v.daysApart,v.counts.priceDrops],["gap",2,0]);
  assert.equal((await read(snap,{date:prior})).status,"missing");
});

test("Worker history: simultaneous deliveries share one first publication",async t=>{
  const {f,deliver,read,count}=await site(t);
  f.set(slot,[listing(20)]);
  const both=await Promise.all([deliver(),deliver()]);
  assert(both.some(v=>v.status==="complete"));
  const result=await read(status);
  assert.equal(result.attempts,1);
  assert.equal(result.schedule.attempts,1);
  assert.equal(result.official.complete,true);
  assert.equal(count(),7);
});

test("Worker history: a delayed delivery that spans midnight cannot fill either day",async t=>{
  const {f,state,deliver,read}=await site(t);
  const midnight=Date.parse(day+"T00:00:00+08:00")+D;
  f.set(midnight-60000,[listing(18)]);
  state.finish=midnight+60000;
  await deliver();
  assert.equal(state.now,midnight+60000);
  for(const date of [day,label(slot+D)]){
    const result=await read(changes,{date});
    assert.equal(result.official,null);
    assert.deepEqual(result.items,[]);
  }
  assert.equal((await deliver()).status,"expired");
});

test("Worker history: a read-only installation stops showing the oldest date at Beijing midnight",async t=>{
  const {state,env,publish,read}=await site(t);
  await publish(slot,17);
  env.HISTORY_MODE="read";
  state.now=Date.parse(day+"T00:00:00+08:00")+30*D-1;
  assert.equal(pick(await read(snap,{date:day})).price.listedMinor,1700);
  state.now++;
  const old=await read(snap,{date:day});
  assert.deepEqual([old.status,old.official,old.items],["expired",null,[]]);
});

test("Worker history: an earlier standalone calendar is not assigned to the current owner",async t=>{
  const {f,state,store,client,deliver,count}=await site(t);
  const local=await f.start();
  await f.prior(local);
  const n=count();
  state.now=slot;
  const c=await client();
  assert.equal(c.list.length,18);
  const response=await c.call(snap,{date:prior});
  assert(response.result.isError);
  assert.match(response.result.content[0].text,/profile unavailable/);
  assert.equal((await deliver()).status,"unconfirmed");
  assert.equal((await store.get("config")).historyRevision,undefined);
  assert.equal(count(),n);
});


// Local native deliveries use the unmodified module export and a fixed clock.
function scheduledLogs(t){
  const rows=[];
  t.mock.method(console,"log",(...args)=>rows.push(args));
  return rows;
}

for(const ms of [0,1,11000,59999]){
  test("Cron minute: accepts offset "+ms+" ms and shares the canonical job",async t=>{
    const {f,state,deliver,count,read}=await site(t);
    const logs=scheduledLogs(t);
    // Model an 08:45:11 scheduled event handled at 08:45:12.
    const at=slot+ms+(ms===11000?1000:0);
    f.set(at,[listing(23)]);
    const done=await deliver(slot+ms);
    assert.deepEqual([done.status,done.outcome,done.scheduledTime,done.startedAt],
      ["complete","published",slot,at]);
    assert.equal(count(),7);
    assert.deepEqual(logs,[[{event:"gameshelf.history.scheduled",phase:"maintenance",
      timing:ms?"within_minute":"aligned",status:"complete",maintenance:"clear"}]]);
    const first=await read(status);
    assert.equal(logs.length,1);
    state.now=slot+60000;
    for(const offset of [59999,11000,0])assert.equal((await deliver(slot+offset)).status,"complete");
    const last=await read(status);
    assert.deepEqual(last.official,first.official);
    assert.deepEqual([last.schedule.scheduledTime,last.attempts,last.schedule.attempts],[slot,1,1]);
    assert.equal(count(),7);
    assert.equal(logs.length,4);
  });
}

test("Cron minute: reject wrong schedule, adjacent minutes, invalid time, future and expired deliveries before setup",async t=>{
  const {state,f,deliver,count,env,store}=await site(t);
  const logs=scheduledLogs(t);
  const writes=()=>f.db.sql.prepare("SELECT total_changes() n").get().n;
  const before=writes();
  state.now=slot+60001;
  assert.equal((await worker.scheduled({cron:"45 8 * * *",scheduledTime:slot+11000},env)).status,"invalid");
  for(const at of [slot-1,slot+60000,slot+11000.5,String(slot),null,NaN,Infinity])
    assert.equal((await deliver(at)).status,"invalid");
  state.now=slot-1;
  assert.equal((await deliver(slot+11000)).status,"early");
  state.now=slot+10999;
  assert.equal((await deliver(slot+11000)).status,"early");
  state.now=Date.parse(day+"T00:00:00+08:00")+D;
  assert.equal((await deliver(slot+11000)).status,"expired");
  assert.equal(count(),0);
  assert.equal(writes(),before);
  assert.equal((await store.get("config")).historyRevision,undefined);
  assert.deepEqual(logs.map(([l])=>l.timing),["other_cron","outside_minute","outside_minute",
    ...Array(5).fill("invalid_time"),...Array(3).fill("within_minute")]);
  assert(logs.every(([l])=>l.phase==="event"&&l.maintenance==="not_run"));
});

test("Cron minute: same-day late delivery retains actual observation and exact references across days",async t=>{
  const {f,deliver,read,count}=await site(t);
  f.set(slot-D+12000,[listing(40)]);
  assert.equal((await deliver(slot-D+11000)).outcome,"published");
  f.set(slot+900000,[listing(20)]);
  const r=await deliver(slot+59999);
  assert.deepEqual([r.scheduledTime,r.startedAt],[slot,slot+900000]);
  const a=await read(snap,{date:prior}),b=await read(snap,{date:day}),delta=await read(changes);
  assert.deepEqual([delta.mode,delta.daysApart,pick(delta).price.deltaMinor],["adjacent",1,-2000]);
  assert.deepEqual([delta.baselineSnapshotId,delta.snapshotId],[a.snapshotId,b.snapshotId]);
  assert.equal(count(),14);
});

test("Cron minute: simultaneous offset and aligned events have one winner",async t=>{
  const {f,deliver,count,read}=await site(t);
  f.set(slot+12000);
  const results=await Promise.all([deliver(slot+11000),deliver(slot)]);
  assert(results.some(r=>r.outcome==="published"));
  assert(!results.some(r=>r.status==="invalid"));
  const s=await read(status);
  assert.deepEqual([s.schedule.attempts,s.attempts,s.official.complete,count()],[1,1,true,7]);
});

test("Cron minute: bounded retry waits from the real response, not the minute boundary",async t=>{
  const {f,state,env,deliver,count,read}=await site(t);
  env.HISTORY_RETRY="bounded";
  const sleeps=[];
  f.set(slot+12000);
  state.wait="125";
  t.mock.method(globalThis,"setTimeout",(wake,ms)=>{
    sleeps.push(ms);
    state.now+=ms;
    state.wait=null;
    wake();
  });
  const logs=scheduledLogs(t);
  const result=await deliver(slot+11000);
  assert.deepEqual(sleeps,[125000]);
  assert.deepEqual([result.status,result.attempts,result.scheduledTime,result.startedAt],
    ["complete",2,slot,slot+137000]);
  assert.equal(logs.length,1);
  const n=count();
  assert.equal((await deliver(slot)).attempts,2);
  assert.equal((await read(status)).schedule.attempts,2);
  assert.equal(count(),n);
});

test("Cron minute: a second offset cannot shorten a hold beyond the wake budget",async t=>{
  const {f,state,env,deliver,count,read}=await site(t);
  env.HISTORY_RETRY="bounded";
  f.set(slot+12000);
  state.wait="905";
  const logs=scheduledLogs(t);
  const wait=await deliver(slot+11000),calls=count();
  assert.deepEqual([wait.status,wait.retryAt],["waiting",slot+917000]);
  assert.deepEqual(logs,[[{event:"gameshelf.history.scheduled",phase:"maintenance",
    timing:"within_minute",status:"waiting",maintenance:"clear"}]]);
  state.wait=null;
  state.now=wait.retryAt-1;
  // A plain re-delivery must leave the last millisecond unspent.
  delete env.HISTORY_RETRY;
  assert.equal((await deliver(slot+59000)).status,"waiting");
  assert.equal((await read(status)).official,null);
  assert.equal(count(),calls);
  state.now++;
  assert.equal((await deliver(slot)).outcome,"published");
});

test("Cron minute: maintenance retires an expired day once on shifted delivery",async t=>{
  const {f,deliver,read,count}=await site(t);
  f.set(slot-30*D+12000);
  assert.equal((await deliver(slot-30*D+11000)).outcome,"published");
  f.set(slot+12000);
  assert.deepEqual((await deliver(slot+11000)).maintenance,{status:"clear",removed:1});
  assert.deepEqual((await deliver(slot)).maintenance,{status:"clear",removed:0});
  assert.equal((await read(snap,{date:label(slot-30*D)})).status,"expired");
  assert.equal((await read(status)).official.complete,true);
  assert.equal(count(),14);
});

test("Cron minute: native outcomes are allowlisted even on missing setup and local service failure",async t=>{
  const {env,state,count}=await site(t,{setup:false});
  state.now=slot+12000;
  const logs=scheduledLogs(t);
  const checks=[
    [{HISTORY_MODE:"read"},"mode","disabled"],
    [{DB:undefined},"bindings","unconfigured"],
    [{},"bootstrap","unconfigured"],
    [{DB:{prepare(){throw Error("synthetic store unavailable");}}},"vault","unconfirmed"]
  ];
  for(const [options,phase,expected] of checks){
    const result=await worker.scheduled(event(slot+11000),{...env,...options},{});
    assert.equal(result.status,expected);
    assert.deepEqual(logs.shift(),[{event:"gameshelf.history.scheduled",phase,
      timing:phase==="mode"?"unchecked":"within_minute",status:expected,maintenance:"not_run"}]);
  }
  assert.equal(logs.length,0);
  assert.equal(count(),0);
});

test("Cron minute: a logging failure does not change publication",async t=>{
  const {f,deliver,read,count}=await site(t);
  f.set(slot+12000);
  t.mock.method(console,"log",()=>{throw Error("Local log sink unavailable");});
  assert.equal((await deliver(slot+11000)).outcome,"published");
  assert.equal((await read(status)).schedule.attempts,1);
  assert.equal(count(),7);
});

// Ordinary scheduled collection and fresh archive clients. An explicit
// empty deals array is coverage for one ID, never a synthetic listing.
const quoteGroups=p=>[p.activeQuoteGames,p.inactiveOnlyGames,p.noOfferGames,p.unknownGames];

test("Price evidence: empty, not yet active and current quotes partition covered IDs",async t=>{
  const {state,deliver,read}=await site(t);
  state.now=slot+12000;
  state.wishes=[1,2,3,4];
  state.library=[1];
  const later=new Date(slot+3600000).toISOString();
  state.rows=[
    {id:id(4),deals:[listing(50)]},
    {id:id(2),deals:[listing(25,2,{startsAt:later})]},
    {id:id(1),deals:[]},
    {id:id(3),deals:[listing(25,1,{productId:"preorder"}),listing(30,2)]}
  ];
  assert.equal((await deliver(slot+11000)).status,"complete");
  const s=await read(status);
  assert.deepEqual(quoteGroups(s.official.prices),[2,1,1,0]);
  assert.equal(s.latestAttempt.prices.missingInEveryRegisteredAttempt,undefined);
  const page=await read(snap),empty=pick(page),future=page.items.find(r=>r.gameId===id(2));
  assert.deepEqual([empty.state,empty.holding.status,empty.offer,empty.price,empty.reminder,empty.purchaseBlocked],
    ["no_offers","in_library",null,null,null,true]);
  assert.deepEqual([future.gameStatus,future.state,future.price.listedMinor,future.reminder,future.purchaseBlocked],
    ["inactive_only","upcoming",2500,null,true]);
  state.now+=2*3600000;
  assert.equal((await read(snap)).items.find(r=>r.gameId===id(2)).price.status,"not_observed_active");
  assert.deepEqual(quoteGroups((await read(status)).official.prices),[2,1,1,0]);
});

test("Price evidence: invalid, duplicate, missing and empty rows do not compensate for one another",async t=>{
  const {state,deliver,read}=await site(t);
  state.now=slot;
  state.wishes=[1,2,3,4,5,6,7];
  state.rows=[{id:id(1),deals:[]},{id:id(2),deals:null},{id:id(3)},
    {id:id(4),deals:[listing(20)]},{id:id(4),deals:[]},
    {id:id(5),deals:[listing(20),listing(30,2,{price:{amount:30,currency:"USD"}})]},
    {id:id(6),deals:[listing(21)]}];
  assert.equal((await deliver()).outcome,"partial");
  const s=await read(status),p=s.latestAttempt.prices;
  assert.deepEqual([p.requestedGames,p.returnedRows,p.receivedGames,p.duplicateRows,p.invalidRows,
    p.invalidOffers,p.missingGames,s.official],[7,7,6,1,2,1,1,null]);
  assert.deepEqual(quoteGroups(p),[1,0,1,5]);
  const page=await read(snap,{view:"latest"});
  const row=n=>page.items.find(r=>r.gameId===id(n));
  assert.deepEqual([1,2,3,4,5,6,7].map(n=>row(n).coverage),
    ["no_offers","partial","partial","conflict","partial","confirmed","missing"]);
  assert.deepEqual([row(5).price.listedMinor,row(5).issues],[2000,["currency_mismatch"]]);
  assert(page.items.every(r=>r.price?.deltaMinor==null&&r.purchaseBlocked&&!r.reminder&&!r.labels.length));
  assert.deepEqual((await read(changes,{view:"latest"})).items,[]);
});

test("Price evidence: intersect missing IDs, never add up different omissions or republish a partial day",async t=>{
  const {state,read,deliver,count}=await site(t);
  state.wishes=[1,2,3,4];
  state.now=slot+12000;
  for(const n of [1,2,1]){
    state.rows=[{id:id(n),deals:[]},{id:id(4),deals:[listing(25)]}];
    const job=await deliver(slot+11000);
    if(job.status==="waiting")state.now=job.retryAt;
    else assert.equal(job.status,"stopped");
  }
  const s=await read(status),p=s.latestAttempt.prices;
  assert.deepEqual([s.status,s.official,s.attempts,p.missingGames,p.missingInEveryRegisteredAttempt],
    ["partial",null,3,2,1]);
  const rows=(await read(snap,{view:"latest"})).items.filter(r=>r.coverage==="missing");
  assert.deepEqual(rows.map(r=>[r.gameId,r.issues]),[[id(2),[]],[id(3),["missing_in_every_registered_attempt"]]]);
  assert(rows.every(r=>r.offer===null&&r.price===null&&r.purchaseBlocked&&!r.reminder));
  const calls=count();
  assert.equal((await deliver(slot+59000)).status,"stopped");
  assert.equal(count(),calls);
});

test("Price evidence: a failed response or an earlier different list cannot establish repetition",async t=>{
  const {state,read,deliver}=await site(t);
  state.now=slot;
  state.error=503;
  const job=await deliver();
  const failed=await read(status);
  assert.deepEqual([failed.status,failed.latestAttempt.prices.failedGames,failed.latestAttempt.prices.missingGames],
    ["failed",2,0]);
  assert.deepEqual(quoteGroups(failed.latestAttempt.prices),[0,0,0,2]);
  state.error=null;
  state.now=job.retryAt;
  state.rows=[{id:id(1),deals:[]}];
  const next=await deliver();
  assert.equal((await read(status)).latestAttempt.prices.missingInEveryRegisteredAttempt,0);
  state.now=next.retryAt;
  state.wishes=[1,2,3];
  assert.equal((await deliver()).status,"stopped");
  const s=await read(status);
  assert.deepEqual([s.attempts,s.latestAttempt.prices.missingGames,s.latestAttempt.prices.missingInEveryRegisteredAttempt],
    [3,2,0]);
});

test("Price evidence: a later full response alone fixes the day, an empty quote cannot create a drop",async t=>{
  const {state,f,read,deliver}=await site(t);
  f.set(slot-D,[]);
  assert.equal((await deliver(slot-D)).status,"complete");
  f.set(slot,[listing(11)],true);
  const job=await deliver();
  assert.equal(job.outcome,"partial");
  f.set(job.retryAt,[listing(20)]);
  assert.equal((await deliver()).status,"complete");
  const s=await read(status);
  assert.deepEqual([s.attempts,s.latestAttempt.prices.missingInEveryRegisteredAttempt],[2,0]);
  for(const view of ["official","latest"]){
    const row=pick(await read(snap,{view}));
    assert.deepEqual([row.price.listedMinor,row.price.deltaMinor,row.labels,row.purchaseBlocked],[2000,null,[],true]);
    const d=await read(changes,{view});
    assert.deepEqual([d.counts.priceDrops,d.counts.samePrice,d.counts.newPromotions],[0,1,0]);
  }
  state.rows=[];
  await deliver(slot+24000);
  assert.equal((await read(status)).official.snapshotId,s.official.snapshotId);
});

test("Price evidence: incomplete plans retain their prices without a deadline alert or purchase inference",async t=>{
  const {f,deliver,read}=await site(t);
  const plan={period:"month",price:{currency:"CNY",amount:40}};
  const variants=[{license:"subscription"},{license:"subscription",renewal:"month"},
    {license:"subscription",editionId:null},{license:"temporary"},{renewal:"month"},
    {license:null,renewal:plan},{license:"subscription",renewal:plan},
    {productId:"preorder"},{license:null,editionId:null,packageId:null,productId:null}];
  for(const [at,n] of [[slot-D,40],[slot,25]]){
    f.set(at,variants.map((extra,i)=>listing(n,i+1,{...extra,expiry:new Date(slot+12*3600000).toISOString()})));
    assert.equal((await deliver(at)).status,"complete");
  }
  for(const view of ["official","latest"]){
    const a=await read(snap,{view}),d=await read(changes,{view});
    const shops=a.items.filter(r=>r.gameId===id(1)).sort((x,y)=>x.offer.shopId-y.offer.shopId);
    assert.equal(shops.length,9);
    assert(shops.every(r=>r.purchaseBlocked&&r.price.listedMinor===2500));
    for(const r of shops.slice(0,6))
      assert.deepEqual([r.reminder,r.price.deltaMinor,r.alternative,r.labels],[null,null,null,[]]);
    assert.deepEqual(shops.slice(6).map(r=>[r.reminder,r.price.deltaMinor]),[["24h",-1500],["24h",-1500],["24h",null]]);
    assert.deepEqual(d.items.filter(r=>r.gameId===id(1)).map(r=>r.offer.shopId).sort(),[7,8,9]);
  }
});
