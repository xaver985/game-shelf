// Run separately in an isolated temporary directory. Node calls two local
// Miniflare D1 bindings. Neither the worker scripts nor the tests fetch data.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {Miniflare} from "miniflare";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {snapshotLimits} from "../../src/snapshot-envelope.mjs";
import {prepareSnapshot,stageSnapshot} from "../../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../../src/snapshot-publication.mjs";
import {expected,sample} from "../helpers/snapshot-fixture.mjs";
import {longSample} from "../helpers/snapshot-long.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";

const key="T4x9".repeat(16),day=86400000,initial=expected.scope.account;
// Only fixture times are synthetic. D1 evaluates its own date on every
// initial publication, including with an injected JavaScript clock.
const today=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",
  year:"numeric",month:"2-digit",day:"2-digit"}).format(Date.now());
const at=Date.parse(today+"T08:45:00+08:00"),reportAt=at+15*60000;
const elapsed=start=>Math.round(performance.now()-start);
const revision=(db,previous,next)=>changeSnapshotRevision(db,{key,previous,next});
function context(offset,account=initial,reportDay=offset){
  const date=new Date(at+offset*day+8*3600000).toISOString().slice(0,10);
  return {key,date,scope:{...expected.scope,account},account:()=>account,clock:()=>reportAt+reportDay*day};
}

// Observe SQL at the binding boundary. Hooks can pause just the conditional
// publication statement, or lose its response after real D1 has committed.
function tracked(db,{before,after,revisions=false}={}){
  const stats={reads:0,writes:0,calls:0,maxParams:0,maxBlob:0};
  return {stats,prepare(sql){
    const watched=revisions?/\bINSERT\s+INTO\s+snapshot_revisions\b/i.test(sql):
      /\bINSERT\s+INTO\s+snapshot_official\b/i.test(sql);
    function wrap(stmt,params=0){
      async function execute(method){
        if(watched)await before?.();
        stats.calls++;
        stats[/\b(INSERT|UPDATE|DELETE)\b/i.test(sql)?"writes":"reads"]++;
        stats.maxParams=Math.max(stats.maxParams,params);
        const result=await stmt[method]();
        for(const row of result.results??[])for(const value of Object.values(row))
          if(Array.isArray(value))stats.maxBlob=Math.max(stats.maxBlob,value.length);
        if(watched)await after?.(result.meta.changes);
        return result;
      }
      return {bind:(...args)=>wrap(stmt.bind(...args),args.length),all:()=>execute("all"),run:()=>execute("run")};
    }
    return wrap(db.prepare(sql));
  }};
}

async function stage(db,ctx,run){
  const options={...ctx,attemptId:crypto.randomUUID(),reportAt:ctx.clock()};
  const pack=await prepareSnapshot(run,options);
  const result=await stageSnapshot(db,pack,options);
  assert.equal(result.status,"ok");
  assert(isDeepStrictEqual(result.run,run));
  return {...ctx,attemptId:options.attemptId,envelopeId:pack.envelopeId};
}

async function count(db,date){
  return (await db.prepare("SELECT count(*) n FROM snapshot_official WHERE archive_day=?").bind(date).first()).n;
}

async function clockBoundary(a,b){
  const midnight=Date.parse(today+"T00:00:00+08:00");
  let instant=midnight-1;
  const ctx={...context(-1),clock:()=>instant};
  const old=await stage(a,ctx,await sample({now:instant-60000}));
  const changes=[];
  const after=n=>changes.push(n);
  // JS still sees yesterday, then crosses midnight immediately before
  // dispatch. Both statements must reach D1 and change zero rows.
  assert.equal((await publishSnapshot(tracked(a,{after}),old)).status,"unconfirmed");
  const crossing=tracked(a,{before:()=>{instant=midnight;},after});
  assert.equal((await publishSnapshot(crossing,old)).status,"expired");
  assert.deepEqual(changes,[0,0]);
  assert.equal(await count(b,ctx.date),0);
  assert.equal((await readOfficialSnapshot(b,ctx)).status,"missing");
  const current={...context(0),clock:Date.now};
  const ref=await stage(b,current,await sample({now:Date.now()}));
  assert.equal((await publishSnapshot(b,ref)).status,"published");
  assert.equal(await count(a,today),1);
}

async function lostRevision(a,b){
  const ledger=()=>b.prepare("SELECT count(*) n,max(seq) latest FROM snapshot_revisions").first();
  for(const [previous,next,n] of [[null,initial,1],[initial,crypto.randomUUID(),2]]){
    let committed=0;
    const interrupted=tracked(a,{revisions:true,after:changes=>{
      committed+=changes;
      throw Error("revision response lost");
    }});
    assert.equal((await revision(interrupted,previous,next)).status,"unconfirmed");
    assert.equal(committed,1);
    const written=await ledger();
    assert.equal(written.n,n);
    assert.equal((await readOfficialSnapshot(b,context(0,next))).status,"missing");
    assert.equal((await revision(b,previous,next)).status,"already_active");
    assert.deepEqual(await ledger(),written);
  }
}

async function race(a,b,same){
  const ctx=context(0);
  const run=await sample({now:at});
  const other=same?run:await sample({now:at,wishes:[],waitlist:[]});
  const left=await stage(a,ctx,run),right=same?left:await stage(b,ctx,other);
  const ready=Promise.withResolvers();
  let arrivals=0;
  function before(){
    if(++arrivals===2)ready.resolve();
    return ready.promise;
  }
  const submit=(db,options)=>publishSnapshot(tracked(db,{before}),options).finally(ready.resolve);
  const results=await Promise.all([submit(a,left),submit(b,right)]);
  assert.equal(arrivals,2);
  assert.deepEqual(results.map(r=>r.status).sort(),[same?"already_published":"conflict","published"]);
  assert.equal(await count(b,ctx.date),1);
  const winner=results[0].status==="published"?run:other;
  for(const db of [b,a]){
    const read=await readOfficialSnapshot(db,ctx);
    assert.equal(read.status,"ok");
    assert(read.candidate&&isDeepStrictEqual(read.run,winner));
  }
}

async function lostReply(a,b){
  const ctx=context(0),run=await sample({now:at,wishes:[],waitlist:[]});
  const ref=await stage(a,ctx,run);
  let committed=0;
  const interrupted=tracked(a,{after:changes=>{
    committed+=changes;
    throw Error("response lost");
  }});
  assert.equal((await publishSnapshot(interrupted,ref)).status,"already_published");
  assert.equal(committed,1);
  assert.equal((await publishSnapshot(b,ref)).status,"already_published");
  assert.equal((await publishSnapshot(b,{...ref,clock:()=>reportAt+day})).status,"already_published");
  assert.equal((await readOfficialSnapshot(b,ctx)).run.list.byGame.size,0);
  assert.equal(await count(a,ctx.date),1);
}

async function corruptReference(a,b){
  const ctx=context(0,initial,1);
  // Both contenders were staged on this day. A broken reference cannot
  // make the other complete attempt the new official result.
  const update=await b.prepare(`UPDATE snapshot_official SET reference=zeroblob(length(reference))
    WHERE archive_day=?`).bind(ctx.date).run();
  assert.equal(update.meta.changes,1);
  const result=await readOfficialSnapshot(a,ctx);
  assert.equal(result.status,"corrupt");
  assert(!Object.hasOwn(result,"run"));
  assert.equal(await count(b,ctx.date),1);
}

async function changedBlock(a,b){
  const ctx=context(0),ref=await stage(a,ctx,await sample({now:at}));
  const edits=async()=>Number((await b.prepare("SELECT edits FROM snapshot_revisions ORDER BY seq DESC LIMIT 1").first()).edits);
  const start=await edits();
  const client=tracked(a,{before:async()=>{
    // Preserve the header and total length. The trigger must invalidate
    // the already completed verification before the INSERT executes.
    await b.prepare(`UPDATE snapshot_blocks
      SET payload=CAST(substr(payload,1,46)||zeroblob(length(payload)-46) AS BLOB)
      WHERE envelope=? AND part=0`).bind(ref.envelopeId).run();
  }});
  const result=await publishSnapshot(client,ref);
  assert.equal(await edits(),start+1);
  assert.equal(result.status,"unconfirmed");
  assert.equal(await count(b,ctx.date),0);
  assert.equal((await publishSnapshot(b,ref)).status,"corrupt");
  assert.equal(await count(a,ctx.date),0);
}

async function switches(a,b){
  // Keep the long-link winner in the same database throughout the switches.
  assert.equal(await count(a,today),1);
  const first=crypto.randomUUID(),second=crypto.randomUUID(),third=crypto.randomUUID();
  assert.equal((await revision(a,initial,first)).status,"ok");
  assert.equal((await readOfficialSnapshot(b,context(0,first))).status,"missing");
  // The old client continues to report its own revision throughout. Only
  // the independently committed revision on the second binding can veto it.
  for(const [previous,next,phase] of [[first,second,"before"],[second,third,"after"]]){
    const ctx=context(0,previous),run=await sample({now:at});
    run.scope.account=previous;
    const ref=await stage(a,ctx,run);
    let switched;
    const client=tracked(a,{[phase]:async()=>{switched=await revision(b,previous,next);}});
    const result=await publishSnapshot(client,ref);
    assert.equal(switched?.status,"ok");
    assert.equal(result.status,"account_changed");
    assert(!Object.hasOwn(result,"run"));
    assert.equal(await count(b,ctx.date),phase==="before"?1:2);
    assert.equal((await readOfficialSnapshot(a,ctx)).status,"account_changed");
    assert.equal((await readOfficialSnapshot(b,context(0,next))).status,"missing");
  }
  assert.equal((await revision(a,first,crypto.randomUUID())).status,"account_changed");
  assert.equal((await revision(b,third,first)).status,"conflict");
  assert.equal((await revision(a,initial,crypto.randomUUID())).status,"account_changed");
  assert.equal((await revision(b,third,initial)).status,"conflict");
  assert.equal((await readOfficialSnapshot(b,context(0,third,1))).status,"missing");
}

async function writeLarge(t,a,b){
  const run=await longSample(at),ctx=context(0),staging=tracked(a),publishing=tracked(b);
  const start=performance.now(),ref=await stage(staging,ctx,run),stageMs=elapsed(start);
  const publishStart=performance.now(),result=await publishSnapshot(publishing,ref);
  assert.equal(result.status,"published");
  t.diagnostic("local-publication "+JSON.stringify({stageMs,publishMs:elapsed(publishStart),
    stage:staging.stats,publish:publishing.stats,nodePeakRssKiB:process.resourceUsage().maxRSS}));
  // A late arrival finished earlier. A restart must never select it by time.
  const late=await stage(a,ctx,await sample({now:at-3600000}));
  assert.equal((await publishSnapshot(b,late)).status,"conflict");
  assert.equal(await count(a,ctx.date),1);
}

async function coldRead(t,db){
  // Fresh module instance and runtime. The caller knows only the key,
  // trusted revision, scope, day and current time, with no saved IDs.
  const {readOfficialSnapshot:read}=await import("../../src/snapshot-publication.mjs?cold");
  const ctx=context(0,initial,1),meter=tracked(db),start=performance.now();
  const result=await read(meter,ctx),readMs=elapsed(start);
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,true);
  const bytes=Buffer.from(encodeSnapshot(result.run));
  assert(bytes.equals(Buffer.from(encodeSnapshot(await longSample(at)))));
  assert.deepEqual([result.run.prices.games.length,result.run.prices.coverage.validOffers],[930,4180]);
  const row=await db.prepare(`SELECT count(*) parts,max(length(b.payload)) maxBlob,
    sum(length(b.payload))+length(a.manifest) sealedBytes,length(o.reference) referenceBytes
    FROM snapshot_official o JOIN snapshot_attempts a USING(attempt,envelope)
    JOIN snapshot_blocks b USING(attempt,envelope) WHERE o.archive_day=?`).bind(ctx.date).first();
  assert.equal(meter.stats.maxBlob,row.maxBlob);
  assert(row.parts>1&&row.referenceBytes>0);
  t.diagnostic("local-cold-read "+JSON.stringify({readMs,read:meter.stats,plainBytes:bytes.length,...row,
    rowEstimate:row.maxBlob+snapshotLimits.reserve,nodePeakRssKiB:process.resourceUsage().maxRSS}));
}

async function clients(d1Persist,work){
  // Give each independent race today's real database clock and its own
  // empty day. Both workers share each database across the cold restart.
  const names=["CLOCK","REVISIONS","SAME","MIXED","EMPTY","LARGE","EDITS"];
  const d1Databases=Object.fromEntries(names.map(name=>[name,"local-publication-"+name]));
  const runtime=new Miniflare({cf:false,d1Persist,workers:["one","two"].map(name=>({
    name,modules:true,script:"export default {}",d1Databases
  }))});
  async function pair(name,create=true){
    const a=await runtime.getD1Database(name,"one"),b=await runtime.getD1Database(name,"two");
    if(create){
      await installSchema(a);
      if(name!=="REVISIONS")assert.equal((await revision(a,null,initial)).status,"ok");
    }
    return [a,b];
  }
  try{await work(pair);}
  finally{await runtime.dispose();}
}

test("local D1 conditional daily publication",{timeout:240000},async t=>{
  const folder=await mkdtemp(join(tmpdir(),"gameshelf-publication-"));
  try{
    await clients(folder,async pair=>{
      await t.test("D1 rejects yesterday even if JS has not crossed midnight",async()=>clockBoundary(...await pair("CLOCK")));
      await t.test("a second client confirms both lost revision replies",async()=>lostRevision(...await pair("REVISIONS")));
      await t.test("two clients publish the exact same package",async()=>race(...await pair("SAME"),true));
      await t.test("two simultaneous packages have one winner",async()=>race(...await pair("MIXED"),false));
      await t.test("a lost commit reply is confirmed even across midnight",async()=>lostReply(...await pair("EMPTY")));
      await t.test("publish a long-link attempt before a late arrival",async sub=>writeLarge(sub,...await pair("LARGE")));
    });
    await clients(folder,async pair=>{
      const [a,b]=await pair("LARGE",false);
      await t.test("cold historical read by day after closing both clients",sub=>coldRead(sub,b));
      await t.test("a corrupted official reference never selects the other contender",
        async()=>corruptReference(...await pair("MIXED",false)));
      await t.test("a direct block edit between verification and commit invalidates publication",
        async()=>changedBlock(...await pair("EDITS")));
      await t.test("revision switches before commit and before delivery",()=>switches(a,b));
    });
  }finally{await rm(folder,{recursive:true,force:true});}
});
