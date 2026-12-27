import test from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {collectSnapshot} from "../src/snapshot-collect.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {encodeSnapshot} from "../src/snapshot-codec.mjs";
import {sealSnapshot} from "../src/snapshot-envelope.mjs";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {at,deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";

const hour=3600000,yesterday="2036-02-29";
const options=(extra={})=>({...expected,key:"T4x9".repeat(16),attemptId:crypto.randomUUID(),
  account:()=>expected.scope.account,rowBudget:524288,...extra});
const reference=(pack,context)=>({...context,envelopeId:pack.envelopeId});
const maps=r=>[r.mapping,r.list.byGame,r.ownership.byGame,r.ownership.evidence];

// Use boolean comparisons for private objects and bytes so a failed assertion
// never dumps the snapshot, database rows or lookup identity.
function restored(result,original,eligible){
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,eligible);
  assert(isDeepStrictEqual(result.run,original));
  assert(Buffer.from(encodeSnapshot(result.run)).equals(Buffer.from(encodeSnapshot(original))));
  const ordered=r=>maps(r).map(m=>m instanceof Map?[...m]:m);
  assert(isDeepStrictEqual(ordered(result.run),ordered(original)));
  return result.run;
}

function unavailable(result,status){
  assert.equal(result.status,status);
  assert(!Object.hasOwn(result,"run")&&!result.candidate);
}

async function replay(db,original,eligible,extra={}){
  const context=options(extra),pack=await prepareSnapshot(original,context);
  const ref=reference(pack,context);
  restored(await stageSnapshot(db,pack,context),original,eligible);
  // Discard the supplied bytes and read through a separate SQLite connection.
  pack.manifest.fill(0);
  for(const block of pack.blocks)block.fill(0);
  const run=restored(await readSnapshot(db.second(),ref),original,eligible);
  return {run,original,ref};
}

function reports(current,history=[]){
  const results={};
  for(const view of ["attempt","official"]){
    const opts={view,reportAt:expected.reportAt};
    const baseline=compareSnapshots(current.original,history.map(h=>h.original),opts);
    results[view]=compareSnapshots(current.run,history.map(h=>h.run),opts);
    assert(isDeepStrictEqual(results[view],baseline));
  }
  return results;
}

test("stored maps retain numeric keys, order, rich offers and eligibility at the requested instant",async t=>{
  const db=snapshotDb(t),saved=await replay(db,await sample(),true,{rowBudget:1024});
  assert(maps(saved.run).every(m=>m instanceof Map));
  assert(saved.run.mapping.has(1)&&!saved.run.mapping.has("1"));
  assert.equal(reports(saved).official.counts.offers,3);
  restored(await readSnapshot(db,{...saved.ref,reportAt:at-1}),saved.original,false);
  restored(await readSnapshot(db,{...saved.ref,reportAt:at}),saved.original,true);
  const empty=await replay(db,await sample({wishes:[],waitlist:[]}),true);
  assert(maps(empty.run).every(m=>m instanceof Map&&!m.size));
  assert.equal(reports(empty).official.selected.state,"empty");
});

test("mapping gaps, a missing price row and a rejected page remain distinct diagnostic attempts",async t=>{
  const db=snapshotDb(t);
  const gaps=await replay(db,await sample({wishes:[1,2,3,4],
    mapping:{"app/1":id(1),"app/2":null,"app/3":"invalid-id"}}),false);
  const {mapping}=gaps.run;
  assert(mapping.get(2)===null&&mapping.get(3)==="invalid"&&!mapping.has(4));
  assert.equal(reports(gaps).official.selected,null);
  const missing=await replay(db,await sample({prices:[{id:id(1),deals:[deal(1)]}]}),false);
  const {attempt}=reports(missing);
  assert.equal(missing.run.prices.coverage.missingGames,1);
  assert(attempt.entries.length===1&&attempt.entries[0].purchaseBlocked);
  const page=await replay(db,await sample({collection:new Response("[]",{status:206})}),false);
  assert(!("mapping" in page.run));
  assert.equal(reports(page).attempt.mode,"failed");
});

test("a stored throttle keeps the completed sibling and skipped tail, a restart keeps only its shell",async t=>{
  const db=snapshotDb(t);
  const limited=await replay(db,await sample({wishes:Array.from({length:401},(_,i)=>i+1),
    prices:ids=>ids[0]===id(1)?new Response(null,{status:429,headers:{"Retry-After":"45"}}):
      ids.map(id=>({id,deals:[deal(1)]}))}),false);
  assert.equal(limited.run.diagnostics.maxRetryAfterSeconds,45);
  assert.deepEqual(limited.run.prices.batches.map(b=>b.status),["failed","complete","not_started"]);
  assert.equal(reports(limited).attempt.entries.length,200);
  const restart=await replay(db,await sample({prices:{restartRequired:true}}),false);
  assert(restart.run.restartRequired&&!restart.run.diagnostics.sources&&!restart.run.prices);
  assert.equal(reports(restart).attempt.entries.length,0);
});

test("restored history preserves the drop and streak without lending eligibility to a failed rerun",async t=>{
  const db=snapshotDb(t),expiry=new Date(expected.reportAt+hour).toISOString();
  const priced=(now,amount)=>sample({now,prices:[{id:id(1),deals:[deal(1)]},
    {id:id(2),deals:[deal(1,amount,{expiry}),deal(1,amount,{expiry})]}]});
  const prior=await replay(db,await priced(at-24*hour,30),true,{date:yesterday});
  const first=await replay(db,await priced(at-hour,25),true);
  for(const {entries,counts} of Object.values(reports(first,[prior]))){
    assert.deepEqual([counts.rawOffers,counts.offers,counts.priceDrops,counts.compressed],[3,2,1,1]);
    assert(entries[0].deltaMinor===-500&&entries[0].reminder==="24h"&&!entries[0].purchaseBlocked);
    assert.equal(entries[1].unchangedDays,2);
  }
  const failed=await replay(db,await sample({prices:new Response(null,{status:500})}),false);
  const {attempt,official}=reports(failed,[first,prior]);
  assert(attempt.mode==="failed"&&official.selected.complete&&!official.attempt.complete);
  restored(await readSnapshot(db,first.ref),first.original,true);
  restored(await readSnapshot(db,failed.ref),failed.original,false);
});

test("archive day follows collection start even when price observation is after Beijing midnight",async t=>{
  const db=snapshotDb(t),midnight=Date.parse("2036-03-01T00:00:00+08:00");
  let clock=midnight-1;
  const run=await collectSnapshot({STEAM_ID64:"76561190000000000",STEAM_API_KEY:"synthetic",
    ITAD_ACCESS_TOKEN:"synthetic"},{account:()=>expected.scope.account,clock:()=>clock,
    async request(url){
      clock=midnight;
      const path=new URL(url).pathname;
      if(path.startsWith("/IWishlist"))return Response.json({response:{items:[]}});
      if(path.startsWith("/IPlayer"))return Response.json({response:{games:[]}});
      return Response.json([]);
    }});
  const saved=await replay(db,run,false,{date:yesterday});
  const {attempt}=reports(saved).attempt;
  assert(attempt.date===expected.date&&attempt.gaps.includes("cross_midnight"));
  unavailable(await readSnapshot(db,{...saved.ref,date:expected.date}),"conflict");
  await assert.rejects(prepareSnapshot(run,options()),{message:"Invalid snapshot attempt"});
});

test("trusted account revision, key, attempt and envelope identities isolate lookups",async t=>{
  const db=snapshotDb(t),original=await sample();
  let revision=expected.scope.account;
  const context=options({account:()=>revision});
  const pack=await prepareSnapshot(original,context),ref=reference(pack,context);
  unavailable(await readSnapshot(db,ref),"missing");
  restored(await stageSnapshot(db,pack,context),original,true);
  const other=await prepareSnapshot(original,context);
  for(const [change,status] of [[{attemptId:crypto.randomUUID()},"missing"],[{key:"X7bt".repeat(16)},"missing"],
    [{date:yesterday},"conflict"],[{envelopeId:other.envelopeId},"conflict"],
    [{scope:{...context.scope,version:2}},"invalid"],[{reportAt:NaN},"invalid"]]){
    unavailable(await readSnapshot(db,{...ref,...change}),status);
  }
  for(const current of ["other-revision","returning-revision"]){
    revision=current;
    unavailable(await readSnapshot(db,ref),"account_changed");
    unavailable(await stageSnapshot(db,pack,context),"account_changed");
    await assert.rejects(prepareSnapshot(original,context),{message:"Snapshot account changed"});
    unavailable(await readSnapshot(db,{...ref,scope:{...context.scope,account:revision}}),"missing");
  }
});

test("independent connections replay identical bytes and only one distinct envelope can bind an attempt",async t=>{
  const db=snapshotDb(t),peer=db.second(),original=await sample();
  const context=options({rowBudget:1024}),pack=await prepareSnapshot(original,context);
  assert(pack.blocks.length>1);
  const same=await Promise.all([stageSnapshot(db,pack,context),stageSnapshot(peer,structuredClone(pack),context)]);
  for(const result of same)restored(result,original,true);
  for(const alternate of [original,await sample({prices:[]})]){
    const opts=options({rowBudget:1024}),runs=[original,alternate];
    const packs=await Promise.all(runs.map(r=>prepareSnapshot(r,opts)));
    assert(packs[0].envelopeId!==packs[1].envelopeId);
    const results=await Promise.all(packs.map((p,i)=>stageSnapshot(i?peer:db,p,opts)));
    assert.deepEqual(results.map(r=>r.status).sort(),["conflict","ok"]);
    const winner=results.findIndex(r=>r.status==="ok"),loser=1-winner;
    restored(results[winner],runs[winner],runs[winner]===original);
    unavailable(results[loser],"conflict");
    unavailable(await stageSnapshot(db,packs[loser],opts),"conflict");
    unavailable(await readSnapshot(peer,reference(packs[loser],opts)),"conflict");
    restored(await readSnapshot(peer,reference(packs[winner],opts)),runs[winner],runs[winner]===original);
  }
});

test("a smaller current write budget can read a small v1 package declaring the original full stride",async t=>{
  const db=snapshotDb(t),run=await sample(),context=options();
  const legacy=await sealSnapshot(run,{...context,rowBudget:2000000});
  const envelopeId=Buffer.from(await crypto.subtle.digest("SHA-256",legacy.manifest)).toString("hex");
  const pack={...legacy,envelopeId};
  assert(legacy.blocks.length===1&&legacy.blocks[0].length<262144);
  restored(await stageSnapshot(db,pack,context),run,true);
  restored(await readSnapshot(db.second(),{...context,envelopeId,rowBudget:262144}),run,true);
});

test("same-day writes in mixed order preserve every independent renewal observation across retries",async t=>{
  const db=snapshotDb(t),peer=db.second();
  const quote=(now,deals)=>sample({now,wishes:[1],waitlist:[],prices:[{id:id(1),deals}]});
  const thin=(amount,extra={})=>deal(1,amount,{productId:"standard",renewal:"month",...extra});
  const plans=[30,35,38].map((amount,i)=>thin(40+i,{renewal:{period:"month",price:{amount,currency:"CNY"}}}));
  const originals=await Promise.all([quote(at-24*hour,[thin(40)]),quote(at-2*hour,[thin(40)]),
    quote(at-hour,plans),quote(at,[thin(25,{expiry:new Date(expected.reportAt+hour).toISOString()})])]);
  const contexts=originals.map((_,i)=>options({date:i?expected.date:yesterday,rowBudget:1024}));
  const packs=await Promise.all(originals.map((run,i)=>prepareSnapshot(run,contexts[i])));
  const refs=packs.map((pack,i)=>reference(pack,contexts[i]));
  const write=async(i,client)=>restored(await stageSnapshot(client,packs[i],contexts[i]),originals[i],true);
  await Promise.all([write(3,db),write(2,peer)]);
  await Promise.all([write(0,peer),write(1,db),write(2,db)]);
  const resealed=await prepareSnapshot(originals[2],contexts[2]);
  unavailable(await stageSnapshot(peer,resealed,contexts[2]),"conflict");
  for(const order of [[0,1,2,3],[3,2,1,0],[2,0,3,1]]){
    const runs=[];
    for(const i of order)runs[i]=restored(await readSnapshot(peer,refs[i]),originals[i],true);
    const offers=i=>runs[i].prices.games[0].offers;
    assert(isDeepStrictEqual(offers(2).map(o=>o.renewal.priceMinor).sort((a,b)=>a-b),[3000,3500,3800]));
    assert([0,1,3].every(i=>offers(i)[0].renewal==="month"));
    assert(isDeepStrictEqual([0,1,3].map(i=>offers(i)[0].priceMinor),[4000,4000,2500]));
    // This tests recovery of the middle evidence. Its effect on the latest
    // purchase recommendation is a separate comparison policy.
    const official=compareSnapshots(runs[3],order.filter(i=>i!==3).map(i=>runs[i]),
      {view:"official",reportAt:expected.reportAt});
    assert.equal(official.selected.observedAt,runs[1].prices.observedAt);
  }
});
