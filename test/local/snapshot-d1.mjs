// Explicit local acceptance with Wrangler's installed Miniflare. No project
// configuration, remote bindings, real credentials or external requests.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {installSchema} from "../helpers/snapshot-schema.mjs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {Miniflare} from "miniflare";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {compareSnapshots} from "../../src/snapshot-compare.mjs";
import {snapshotLimits} from "../../src/snapshot-envelope.mjs";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../../src/snapshot-store.mjs";
import {at,deal,expected,id,sample} from "../helpers/snapshot-fixture.mjs";

// Supply one budget to measure peak RSS in an independent Node process.
const budgets=process.argv.length===2?[524288,262144]:[Number(process.argv[2])];
assert(process.argv.length<=3&&[524288,262144].includes(budgets[0]));
const options=(rowBudget=budgets[0],date=expected.date)=>({...expected,date,rowBudget,
  attemptId:crypto.randomUUID(),key:"T4x9".repeat(16),account:()=>expected.scope.account});
const range=n=>Array.from({length:n},(_,i)=>i+1);
const maps=r=>[r.mapping,r.list.byGame,r.ownership.byGame,r.ownership.evidence].map(m=>m&&[...m]);
const ms=start=>Math.round(performance.now()-start);

// Count only application SQL, excluding schema setup and test assertions.
// Each run/all below is one actual D1 binding call. No statements are batched.
function measured(db){
  const stats={reads:0,writes:0,calls:0,maxParams:0,maxBlobs:0,maxBlob:0};
  return {stats,prepare(sql){
    const stmt=db.prepare(sql);
    return {bind(...args){
      const bound=stmt.bind(...args);
      async function execute(method){
        stats.calls++;
        stats[/^\s*SELECT/i.test(sql)?"reads":"writes"]++;
        stats.maxParams=Math.max(stats.maxParams,args.length);
        const result=await bound[method]();
        let blobs=0;
        for(const row of result.results??[])for(const value of Object.values(row)){
          if(Array.isArray(value)){
            blobs++;
            stats.maxBlob=Math.max(stats.maxBlob,value.length);
          }
        }
        stats.maxBlobs=Math.max(stats.maxBlobs,blobs);
        return result;
      }
      return {run:()=>execute("run"),all:()=>execute("all")};
    }};
  }};
}

function checkResult(result,original,candidate){
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,candidate);
  assert(isDeepStrictEqual(result.run,original));
}

// Retain the synthetic control, identity and sizes only. The envelope is
// out of scope by the time the database is closed and opened again.
async function save(db,run,candidate,context=options(),retry){
  const start=performance.now(),pack=await prepareSnapshot(run,context);
  const prepareMs=ms(start),meter=measured(db),write=performance.now();
  const result=await stageSnapshot(meter,pack,context);
  const stageMs=ms(write);
  checkResult(result,run,candidate);
  if(retry)checkResult(await stageSnapshot(retry,pack,context),run,candidate);
  const sealedBytes=pack.blocks.reduce((n,b)=>n+b.byteLength,pack.manifest.byteLength);
  return {run,candidate,context:{...context,envelopeId:pack.envelopeId},
    prepareMs,stageMs,stage:meter.stats,sealedBytes,blocks:pack.blocks.length};
}

async function restore(db,saved){
  const {run,candidate,context}=saved,meter=measured(db),start=performance.now();
  const result=await readSnapshot(meter,context);
  const readMs=ms(start);
  checkResult(result,run,candidate);
  const bytes=Buffer.from(encodeSnapshot(run));
  assert(bytes.equals(Buffer.from(encodeSnapshot(result.run))));
  assert(isDeepStrictEqual(maps(run),maps(result.run)));
  for(const view of ["attempt","official"]){
    const opts={view,reportAt:context.reportAt};
    assert(isDeepStrictEqual(compareSnapshots(result.run,[],opts),compareSnapshots(run,[],opts)));
  }
  return {plainBytes:bytes.length,readMs,read:meter.stats};
}

async function large(variant){
  if(variant==="utf8"){
    const url="https://store.invalid/game?q="+"券🎮".repeat(100000);
    return sample({wishes:[1],waitlist:[],prices:[{id:id(1),deals:[deal(1,25,{url})]}]});
  }
  return sample({wishes:range(930),waitlist:[{id:id(930)}],prices:keys=>keys.map(id=>{
    const n=Number(id.slice(-12)),extra={};
    if(variant!=="plain"){
      extra.productId="game-"+n;
      extra.drm=[{id:2,name:"Steam"}];
      extra.url="https://store.invalid/games/"+n;
      if(variant==="long-url")extra.url+="?context="+"A".repeat(300);
    }
    return {id,deals:range(n<=460?5:4).map(shop=>deal(shop,10+shop,extra)).reverse()};
  }).reverse()});
}

async function sizes(t,db,saved){
  const {variant,run,context,prepareMs,stageMs,stage,sealedBytes,blocks}=saved;
  const {plainBytes,readMs,read}=await restore(db,saved);
  const {results}=await db.prepare(`SELECT length(a.manifest) manifestBytes, count(*) parts,
    sum(length(b.payload)) dataBytes, max(length(b.payload)) maxBlob,
    sum(typeof(b.payload)='blob') blobs FROM snapshot_attempts a
    JOIN snapshot_blocks b USING(attempt,envelope)
    WHERE a.envelope=? AND a.ready=1 AND typeof(a.manifest)='blob' GROUP BY a.attempt`)
    .bind(context.envelopeId).all();
  assert.equal(results.length,1);
  const {manifestBytes,parts,dataBytes,maxBlob,blobs}=results[0];
  assert.deepEqual([parts,blobs,dataBytes+manifestBytes],[blocks,blocks,sealedBytes]);
  assert(blocks>1&&maxBlob+snapshotLimits.reserve<=context.rowBudget);
  for(const stats of [stage,read]){
    // Miniflare returns a number[] for each BLOB, one per round trip.
    assert.equal(stats.maxBlobs,1);
    assert.equal(stats.maxBlob,maxBlob);
  }
  const {requests}=run.diagnostics.performance;
  if(variant!=="utf8")assert.deepEqual([run.prices.games.length,run.prices.coverage.validOffers,requests],[930,4180,12]);
  t.diagnostic("local-d1 "+JSON.stringify({variant,rowBudget:context.rowBudget,requests,
    plainBytes,sealedBytes,manifests:results.length,manifestBytes,blocks,maxBlob,
    rowEstimate:maxBlob+snapshotLimits.reserve,binding:"number[]",stage,read,prepareMs,stageMs,readMs,
    nodePeakRssKiB:process.resourceUsage().maxRSS}));
}

async function races(a,b){
  const run=await sample();
  for(const same of [true,false]){
    const ctx=options(),left=await prepareSnapshot(run,ctx);
    const right=same?structuredClone(left):await prepareSnapshot(run,ctx);
    const results=await Promise.all([stageSnapshot(a,left,ctx),stageSnapshot(b,right,ctx)]);
    assert.deepEqual(results.map(r=>r.status).sort(),same?["ok","ok"]:["conflict","ok"]);
    const winner=results[0].status==="ok"?left:right;
    checkResult(await stageSnapshot(b,winner,ctx),run,true);
    checkResult(await readSnapshot(a,{...ctx,envelopeId:winner.envelopeId}),run,true);
  }
}

// Persist four attempts independently. Only the middle run carries the
// renewal amounts. Never elect a daily record or infer a recommendation.
async function renewalHistory(a,b){
  const hour=3600000,expiry=new Date(expected.reportAt+hour).toISOString();
  const priced=(now,price,terms)=>sample({now,wishes:[1],waitlist:[],prices:[{id:id(1),
    deals:terms.map((amount,i)=>deal(1,price+i,{productId:"sku",expiry:now===at?expiry:null,
      renewal:amount?{period:"month",price:{amount,currency:"CNY"}}:"month"}))}]});
  const prior=await save(a,await priced(at-24*hour,40,[null]),true,options(budgets[0],"2036-02-29"));
  const first=await priced(at-2*hour,40,[null]),middle=await priced(at-hour,40,[30,35,38]);
  const [early,details]=await Promise.all([save(a,first,true),save(b,middle,true,options(),a)]);
  const last=await save(b,await priced(at,25,[null]),true);
  return [last,prior,early,details];
}

test("isolated local D1 persistence and concurrent bindings",{timeout:240000},async t=>{
  const d1Persist=await mkdtemp(join(tmpdir(),"gameshelf-d1-"));
  const start=()=>new Miniflare({cf:false,d1Persist,workers:["first","second"].map(name=>({
    name,modules:true,script:"export default {}",d1Databases:{DB:"local-test"}
  }))});
  let runtime=start();
  try{
    const a=await runtime.getD1Database("DB","first"),b=await runtime.getD1Database("DB","second");
    await installSchema(a);
    await t.test("same-package retries converge and a reseal conflicts",()=>races(a,b));
    const history=await renewalHistory(a,b);
    const saved=[];
    for(const variant of ["plain","url-drm","long-url","utf8"]){
      const run=await large(variant);
      run.diagnostics.performance.elapsedMs=0;
      for(const budget of budgets)saved.push({variant,...await save(a,run,true,options(budget))});
    }
    const midnight=Date.parse("2036-03-01T00:00:00+08:00");
    const diagnostics=[];
    for(const [input,candidate,date] of [
      [{wishes:[],waitlist:[]},true],[{prices:[]},false],[{collection:null},false],
      [{prices:new Response(null,{status:429,headers:{"Retry-After":"45"}})},false],
      [{prices:{restartRequired:true}},false],[{now:midnight-1,finish:midnight},false,"2036-02-29"]
    ])diagnostics.push(await save(a,await sample(input),candidate,options(budgets[0],date)));
    await runtime.dispose();
    runtime=start();
    const db=await runtime.getD1Database("DB","second");
    await t.test("out-of-order reads retain all three renewal plans after a concurrent retry",async()=>{
      for(const attempt of history)await restore(db,attempt);
      const {context}=history.at(-1);
      const replay=await readSnapshot(db,{...context,reportAt:at-3600001});
      checkResult(replay,history.at(-1).run,false);
      const amounts=replay.run.prices.games[0].offers.map(o=>o.renewal.priceMinor).sort((a,b)=>a-b);
      assert(isDeepStrictEqual(amounts,[3000,3500,3800]));
    });
    await t.test("empty, incomplete, failed, throttled, restarted and midnight attempts survive reopening",async()=>{
      for(const attempt of diagnostics)await restore(db,attempt);
    });
    for(const entry of saved)await t.test(entry.variant+" at "+entry.context.rowBudget,sub=>sizes(sub,db,entry));
  }finally{
    await runtime.dispose();
    await rm(d1Persist,{recursive:true,force:true});
  }
});
