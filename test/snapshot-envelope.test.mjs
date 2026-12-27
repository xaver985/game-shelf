import test from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {encodeSnapshot} from "../src/snapshot-codec.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {openSnapshot,sealSnapshot,snapshotLimits} from "../src/snapshot-envelope.mjs";
import {at,deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";

const key=Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const range=n=>Array.from({length:n},(_,i)=>i+1);
const maps=r=>[r.mapping,r.list.byGame,r.ownership.byGame,r.ownership.evidence];
const yesterday="2036-02-29",hour=3600000;

// Keep the original bytes in memory only. Avoid printing entire snapshots
// or authenticated rows in assertion failures.
async function replay(original,eligible,date=expected.date){
  const context={...expected,date,key,attemptId:crypto.randomUUID()};
  const bytes=Buffer.from(encodeSnapshot(original));
  const bundle=await sealSnapshot(original,context);
  const {run,candidate}=await openSnapshot(bundle,context);
  assert.equal(candidate,eligible);
  assert(isDeepStrictEqual(run,original));
  assert(bytes.equals(Buffer.from(encodeSnapshot(run))));
  return {original,run,context,bundle,plainBytes:bytes.byteLength};
}

function views(current,history=[]){
  const reports={};
  for(const view of ["attempt","official"]){
    const options={view,reportAt:expected.reportAt};
    const before=compareSnapshots(current.original,history.map(h=>h.original),options);
    reports[view]=compareSnapshots(current.run,history.map(h=>h.run),options);
    assert(isDeepStrictEqual(reports[view],before));
  }
  return reports;
}

test("replaying one envelope preserves all four map orders and checks eligibility at read time",async()=>{
  const saved=await replay(await sample(),true);
  const {run,original,bundle,context}=saved;
  assert(isDeepStrictEqual(maps(run).map(m=>[...m]),maps(original).map(m=>[...m])));
  assert(run.mapping.has(1)&&!run.mapping.has("1"));
  assert.equal(views(saved).official.counts.offers,3);
  const early=await openSnapshot(bundle,{...context,reportAt:at-1});
  assert.equal(early.candidate,false);
  assert(isDeepStrictEqual(early.run,original));
  assert.equal((await openSnapshot(bundle,context)).candidate,true);
});

test("empty lists remain eligible with four empty maps",async()=>{
  const saved=await replay(await sample({wishes:[],waitlist:[]}),true);
  assert(maps(saved.run).every(m=>m instanceof Map&&m.size===0));
  assert.equal(views(saved).official.selected.state,"empty");
});

test("diagnostic lookup replay distinguishes null, invalid and absent app keys",async()=>{
  const saved=await replay(await sample({wishes:range(4),mapping:{
    "app/1":id(1),"app/2":null,"app/3":"invalid-id"}}),false);
  const {mapping}=saved.run;
  assert.equal(mapping.get(2),null);
  assert.equal(mapping.get(3),"invalid");
  assert(!mapping.has(4));
  assert.equal(views(saved).official.selected,null);
});

test("partial coverage retains observations but blocks purchase",async()=>{
  const saved=await replay(await sample({prices:[{id:id(1),deals:[deal(1)]}]}),false);
  const {attempt,official}=views(saved);
  assert.equal(saved.run.prices.coverage.missingGames,1);
  assert.deepEqual([attempt.mode,attempt.entries.length,attempt.entries[0].purchaseBlocked],["incomplete",1,true]);
  assert.equal(official.selected,null);
});

test("429 replay retains the successful sibling, backoff and unstarted tail",async()=>{
  const saved=await replay(await sample({wishes:range(401),prices:keys=>keys[0]===id(1)?
    new Response(null,{status:429,headers:{"Retry-After":"45"}}):keys.map(id=>({id,deals:[deal(1)]}))}),false);
  const {diagnostics,prices}=saved.run;
  assert.equal(diagnostics.maxRetryAfterSeconds,45);
  assert.deepEqual(prices.batches.map(b=>b.status),["failed","complete","not_started"]);
  assert.equal(views(saved).attempt.entries.length,200);
});

test("explicit restarts recover only the failed shell",async()=>{
  for(const stage of ["waitlist","mapping","prices"]){
    const saved=await replay(await sample({[stage]:{restartRequired:true}}),false);
    const {run}=saved;
    assert.equal(run.restartRequired,true);
    assert(!("sources" in run.diagnostics||"mapping" in run||"prices" in run));
    assert.equal(views(saved).attempt.entries.length,0);
  }
});

test("a run crossing Beijing midnight is diagnostic under its start date only",async()=>{
  const midnight=Date.parse("2036-03-01T00:00:00+08:00");
  for(const prices of [undefined,new Response(null,{status:500})]){
    const saved=await replay(await sample({now:midnight-1,finish:midnight,prices}),false,yesterday);
    const nextDay={...saved.context,date:expected.date};
    assert(views(saved).attempt.attempt.gaps.includes("cross_midnight"));
    await assert.rejects(sealSnapshot(saved.original,nextDay));
    await assert.rejects(openSnapshot(saved.bundle,nextDay));
  }
});

test("restored history keeps the drop, streak and deadline without qualifying a failed rerun",async()=>{
  const expiry=new Date(expected.reportAt+hour).toISOString();
  const priced=(now,amount)=>sample({now,prices:[{id:id(1),deals:[deal(1)]},
    {id:id(2),deals:[deal(1,amount,{expiry}),deal(1,amount,{expiry})]}]});
  const prior=await replay(await priced(at-24*hour,30),true,yesterday);
  const first=await replay(await priced(at-hour,25),true);
  for(const report of Object.values(views(first,[prior]))){
    const {rawOffers,offers,priceDrops,compressed}=report.counts;
    assert.deepEqual([rawOffers,offers,priceDrops,compressed],[3,2,1,1]);
    const [drop,steady]=report.entries;
    assert(drop.gameId===id(2)&&steady.gameId===id(1));
    assert.deepEqual([drop.deltaMinor,drop.reminder,drop.purchaseBlocked,steady.unchangedDays],[-500,"24h",false,2]);
  }
  const failed=await replay(await sample({prices:new Response(null,{status:500})}),false);
  const {attempt,official}=views(failed,[first,prior]);
  assert.deepEqual([attempt.mode,official.selected.complete,official.attempt.complete],["failed",true,false]);
  assert.equal(official.games[1].lowest.deltaMinor,-500);
});

for(const variant of ["plain","url-drm","long-url"]){
  test("binary envelope replays 930 games and 4180 offers with "+variant+" listings",async t=>{
    const calls=[];
    const run=await sample({calls,wishes:range(930),waitlist:[{id:id(930)}],prices:keys=>keys.map(id=>{
      const n=Number(id.slice(-12)),extra={};
      if(variant!=="plain"){
        extra.productId="game-"+n;
        extra.drm=[{id:2,name:"Steam"}];
        extra.url="https://store.invalid/games/"+n;
        if(variant==="long-url")extra.url+="?context="+"A".repeat(300);
      }
      return {id,deals:range(n<=460?5:4).map(shop=>deal(shop,10+shop,extra)).reverse()};
    }).reverse()});
    // Match the codec sizing fixtures, fixing only the elapsed wall time.
    run.diagnostics.performance.elapsedMs=0;
    const saved=await replay(run,true),{games,rawOffers,offers}=views(saved).official.counts;
    assert.deepEqual([games,rawOffers,offers,calls.length],[930,4180,4180,12]);
    assert.deepEqual(calls.slice(5).map(([,size])=>size),[500,430,200,200,200,200,130]);
    const {plainBytes,bundle}=saved,{reserve,rowBudget,overhead}=snapshotLimits;
    const sizes=bundle.blocks.map(block=>block.byteLength),manifestBytes=bundle.manifest.byteLength;
    const maxBlock=Math.max(...sizes),maxRow=Math.max(maxBlock,manifestBytes)+reserve;
    const sealedBytes=sizes.reduce((a,b)=>a+b,manifestBytes);
    assert.equal(sealedBytes,plainBytes+sizes.length*overhead+manifestBytes);
    assert(maxRow<=rowBudget);
    t.diagnostic("envelope "+JSON.stringify({variant,requests:calls.length,plainBytes,sealedBytes,
      blocks:sizes.length,maxBlock,manifestBytes,maxRow,remaining:rowBudget-maxRow}));
  });
}
