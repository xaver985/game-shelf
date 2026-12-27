import test from "node:test";
import assert from "node:assert/strict";
import {encodeSnapshot} from "../src/snapshot-codec.mjs";
import {openSnapshot,sealSnapshot,snapshotLimits} from "../src/snapshot-envelope.mjs";
import {deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";

const {reserve,overhead,manifestBytes,maxBlocks}=snapshotLimits;
const minimum=reserve+manifestBytes;
const options=rowBudget=>({...expected,key:"T4x9".repeat(16),attemptId:crypto.randomUUID(),rowBudget});
const invalid={message:"Invalid snapshot envelope"};

async function listing(query){
  const url="https://store.invalid/item?q="+query;
  const run=await sample({wishes:[1],waitlist:[],prices:[{id:id(1),deals:[deal(1,25,{url})]}]});
  run.diagnostics.performance.elapsedMs=0;
  return run;
}

// ASCII padding grows the canonical snapshot by exactly one byte per character.
async function sized(bytes){
  const base=Buffer.byteLength(encodeSnapshot(await listing("")));
  const run=await listing("x".repeat(bytes-base));
  assert.equal(Buffer.byteLength(encodeSnapshot(run)),bytes);
  return run;
}

async function roundTrip(run,context){
  const text=encodeSnapshot(run),size=Buffer.byteLength(text);
  const stride=context.rowBudget-reserve-overhead;
  const bundle=await sealSnapshot(run,context),{manifest,blocks}=bundle;
  assert(manifest instanceof Uint8Array);
  assert.equal(manifest.byteLength,manifestBytes);
  assert(manifest.byteLength+reserve<=context.rowBudget);
  assert.equal(blocks.length,Math.ceil(size/stride));
  for(const [i,block] of blocks.entries()){
    assert(block instanceof Uint8Array);
    assert.equal(block.byteLength,overhead+Math.min(stride,size-i*stride));
    assert(block.byteLength+reserve<=context.rowBudget);
  }
  const result=await openSnapshot(bundle,context);
  assert.equal(result.candidate,true);
  assert(encodeSnapshot(result.run)===text);
  return bundle;
}

test("the manifest sets the smallest usable row budget, including the reserved bytes",async()=>{
  const run=await sample(),context=options(minimum);
  const bundle=await roundTrip(run,context);
  await roundTrip(run,options(minimum+1));
  const short={...context,rowBudget:minimum-1};
  await assert.rejects(sealSnapshot(run,short),invalid);
  await assert.rejects(openSnapshot(bundle,short),invalid);
});

test("invalid or oversized budgets are rejected on both write and read",async()=>{
  const run=await sample(),context=options(2000000);
  const bundle=await roundTrip(run,context);
  for(const rowBudget of [0,-1,512.5,NaN,Infinity,null,false,"512",{},2000001]){
    const bad={...context,rowBudget};
    await assert.rejects(sealSnapshot(run,bad),invalid);
    await assert.rejects(openSnapshot(bundle,bad),invalid);
  }
});

// 19800 divides evenly at all four boundaries. One byte less per row
// requires exactly one extra block, even as the index gains a digit.
for(const count of [1,2,9,99]){
  test("one byte on either side of the exact budget for "+count+" full block"+(count===1?"":"s"),async()=>{
    const size=19800,run=await sized(size),budget=reserve+overhead+size/count;
    for(const delta of [-1,0,1]){
      const context=options(budget+delta),bundle=await roundTrip(run,context);
      assert.equal(bundle.blocks.length,count+Number(delta<0));
      if(!delta)await assert.rejects(openSnapshot(bundle,{...context,rowBudget:budget-1}),invalid);
    }
  });
}

test("the last permitted block fits and one more payload byte exceeds the block limit",async()=>{
  const capacity=maxBlocks*(minimum-reserve-overhead),context=options(minimum);
  const bundle=await roundTrip(await sized(capacity),context);
  assert.equal(bundle.blocks.length,maxBlocks);
  await assert.rejects(sealSnapshot(await sized(capacity+1),context),invalid);
  await assert.rejects(openSnapshot({...bundle,blocks:[...bundle.blocks,bundle.blocks[0]]},context),invalid);
});

test("oversize evidence fails before projection even when shared across many listings",async()=>{
  const run=await listing(""),context=options(snapshotLimits.rowBudget);
  const [game]=run.prices.games,[offer]=game.offers;
  offer.productId="z".repeat(snapshotLimits.maxBytes+1);
  await assert.rejects(sealSnapshot(run,context),invalid);
  offer.productId="z".repeat(65536);
  game.offers=Array(512).fill(offer);
  await assert.rejects(sealSnapshot(run,context),invalid);
});

test("one oversized store link survives cuts inside both a Chinese character and an emoji",async()=>{
  const query="券🎮".repeat(300000),run=await listing(query);
  assert(Buffer.byteLength(query)>snapshotLimits.rowBudget);
  const bytes=Buffer.from(encodeSnapshot(run)),stride=262144;
  const {blocks}=await roundTrip(run,options(reserve+overhead+stride));
  // Inspect the actual slice boundaries in the source bytes. No fragment
  // should need to be valid UTF-8 on its own.
  for(const symbol of ["券","🎮"]){
    const token=Buffer.from(symbol);
    assert(blocks.slice(1).some((_,i)=>{
      const cut=(i+1)*stride,start=bytes.lastIndexOf(token,cut-1);
      return start>=0&&cut<start+token.length;
    }));
  }
});
