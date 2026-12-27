import test from "node:test";
import assert from "node:assert/strict";
import {createCipheriv,createHash,hkdfSync,randomBytes} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {encodeSnapshot} from "../src/snapshot-codec.mjs";
import {openSnapshot,sealSnapshot,snapshotLimits} from "../src/snapshot-envelope.mjs";
import {at,expected,sample} from "./helpers/snapshot-fixture.mjs";

const key=Buffer.alloc(32,167).toString("base64");
const context={...expected,key,attemptId:"合成采集🎮/01",rowBudget:1024};
const view=row=>new DataView(row.buffer,row.byteOffset,row.byteLength);
const rows=bundle=>[bundle.manifest,...bundle.blocks];
const rejected=(promise,label)=>assert.rejects(promise,error=>
  error.message==="Invalid snapshot envelope"&&error.cause===undefined&&!Object.keys(error).length,label);

async function restored(bundle,run,options=context){
  const result=await openSnapshot(bundle,options);
  assert(isDeepStrictEqual(result.run,run));
  assert.equal(result.candidate,true);
}

test("snapshot keys accept both vault formats and padded or unpadded base64",async()=>{
  const run=await sample();
  const compact=key.slice(0,-1),machine="Z5v8kW3q".repeat(8);
  for(const [write,read] of [[key,compact],[compact,key],[machine,machine]]){
    const bundle=await sealSnapshot(run,{...context,key:write});
    await restored(bundle,run,{...context,key:read});
    await rejected(openSnapshot(bundle,{...context,key:Buffer.alloc(32,173).toString("base64")}));
  }
});

test("trusted scope, archive date and attempt ID are required independently of the stored rows",async()=>{
  const run=await sample(),bundle=await sealSnapshot(run,context);
  for(const [field,value] of Object.entries({account:"different-account",source:"other",market:"JP",
    currency:"JPY",group:"giveaway",version:2})){
    const scope={...expected.scope,[field]:value};
    await rejected(sealSnapshot(run,{...context,scope}),field);
    await rejected(openSnapshot(bundle,{...context,scope}),field);
    delete scope[field];
    await rejected(openSnapshot(bundle,{...context,scope}),field);
  }
  const limit="🎮".repeat(64);
  const full={...context,attemptId:limit};
  await restored(await sealSnapshot(run,full),run,full);
  await rejected(openSnapshot(bundle,{...context,attemptId:context.attemptId+"2"}));
  for(const reportAt of [undefined,NaN,"2036-03-01",1.25,Number.MAX_SAFE_INTEGER])
    await rejected(openSnapshot(bundle,{...context,reportAt}));
  const invalidIds=[undefined,1,""," "," padded ","\ud800",limit+"a"];
  for(const invalid of [{key:"private-bad-key"},{key:Buffer.alloc(32)},{scope:null},{date:"2036-02-29"},
    {date:"2036-02-30"},{date:undefined},...invalidIds.map(attemptId=>({attemptId}))]){
    const options={...context,...invalid};
    await rejected(sealSnapshot(run,options));
    await rejected(openSnapshot(bundle,options));
  }
  run.diagnostics.error={message:"private-upstream-response"};
  await rejected(sealSnapshot(run,context));
});

test("each sealing has fresh IVs, while shuffled reads can replay the original bytes",async()=>{
  const run=await sample(),a=await sealSnapshot(run,context),b=await sealSnapshot(run,context);
  assert(a.blocks.length>=3);
  const all=[...rows(a),...rows(b)];
  const ivs=new Set();
  for(const row of all){
    assert(row instanceof Uint8Array);
    ivs.add(Buffer.from(row.subarray(34,46)).toString("hex"));
    for(const privateText of [key,context.scope.account,context.attemptId,"https://store.invalid/item"])
      assert(!Buffer.from(row).includes(privateText));
  }
  assert.equal(ivs.size,all.length);
  assert(!a.manifest.subarray(2,18).every((byte,i)=>byte===b.manifest[i+2]));
  const shuffled={manifest:a.manifest,blocks:a.blocks.toReversed()},before=structuredClone(shuffled);
  await restored(shuffled,run);
  await restored(shuffled,run);
  assert(isDeepStrictEqual(shuffled,before));
  // Storage may hand back a view into a larger allocation.
  function asView(row){
    const bytes=Buffer.alloc(row.length+8,255);
    bytes.set(row,3);
    return bytes.subarray(3,-5);
  }
  await restored({manifest:asView(a.manifest),blocks:a.blocks.map(asView)},run);
  await restored(a,run);
  await restored(b,run);
});

test("a root and its rows cannot be mixed across reseals, attempts, days or accounts",async()=>{
  const run=await sample(),a=await sealSnapshot(run,context);
  const changed=structuredClone(run);
  changed.prices.games[0].offers[0].url="https://store.invalid/else";
  const prior=await sample({now:at-86400000});
  const scope={...expected.scope,account:"second-account"};
  for(const [other,options] of [[run,context],[changed,context],[run,{...context,attemptId:"other"}],
    [prior,{...context,date:"2036-02-29"}],[{...run,scope},{...context,scope}]]){
    const b=await sealSnapshot(other,options);
    await restored(b,other,options);
    assert.equal(a.blocks[0].length,b.blocks[0].length);
    await rejected(openSnapshot({...a,blocks:[b.blocks[0],...a.blocks.slice(1)]},context));
    await rejected(openSnapshot({...a,manifest:b.manifest},context));
  }
});

test("the reader requires exactly one row per authenticated index and the correct row type",async()=>{
  const run=await sample(),a=await sealSnapshot(run,context);
  const {manifest,blocks}=a;
  const extended=[...blocks.slice(0,-1),new Uint8Array([...blocks.at(-1),0])];
  for(const bundle of [null,{},{blocks},{manifest},{manifest,blocks:[]},{manifest,blocks:blocks.slice(1)},
    {manifest,blocks:blocks.slice(0,-1)},{manifest,blocks:[...blocks,blocks[0]]},
    {manifest,blocks:extended},{manifest:[...manifest],blocks},
    {manifest,blocks:[blocks[1],...blocks.slice(1)]},{manifest,blocks:[null,...blocks.slice(1)]},
    {manifest:blocks[0],blocks},{manifest,blocks:[manifest,...blocks.slice(1)]}]){
    await rejected(openSnapshot(bundle,context));
  }
  // Leave the payloads in place and exchange just the header indices.
  const [first,second]=blocks.map(view);
  const index=first.getUint32(30);
  first.setUint32(30,second.getUint32(30));
  second.setUint32(30,index);
  await rejected(openSnapshot(a,context));
});

for(const kind of ["manifest","block"]){
  test("invalid "+kind+" metadata, lengths, IV, ciphertext and tag fail with a single public error",async()=>{
    const bundle=await sealSnapshot(await sample(),context);
    const root=kind==="manifest",row=root?bundle.manifest:bundle.blocks[0];
    assert.deepEqual([row[0],row[1],view(row).getUint32(18)],[1,root?2:1,bundle.blocks.length]);
    async function rejectRow(replacement,label){
      const altered=root?{...bundle,manifest:replacement}:{...bundle,blocks:[replacement,...bundle.blocks.slice(1)]};
      await rejected(openSnapshot(altered,context),label);
    }
    for(const offset of [0,1,2,18,22,26,30,34,46,row.length-1]){
      const copy=row.slice();
      copy[offset]^=1;
      await rejectRow(copy,"byte "+offset);
    }
    for(const [offset,value] of [[18,0],[18,snapshotLimits.maxBlocks+1],[22,0],[22,snapshotLimits.maxBytes+1],
      [26,0],[26,0xffffffff]]){
      const copy=row.slice();
      view(copy).setUint32(offset,value);
      await rejectRow(copy,"size field "+offset);
    }
    await rejectRow(row.slice(0,12),"truncated header");
    await rejectRow(row.slice(0,-1),"truncated tag");
    await rejectRow(new Uint8Array([...row,0]),"extra byte");
    const oversized=new Uint8Array(context.rowBudget+1);
    oversized.set(row);
    await rejectRow(oversized,"over budget");
  });
}

// An independent one-block writer checks wire compatibility. This also
// exercises the checks *after* GCM authentication, without a test-only
// bypass in the reader or changing a sealed row in place.
function fixture(plain,counts=[1,2,3,3],wrongSet=false){
  const {scope:s,date,attemptId}=context;
  const identity=Buffer.from(JSON.stringify([s.version,s.account,s.source,s.market,s.currency,s.group,date,attemptId]));
  const salt=randomBytes(16),payload=Buffer.from(plain);
  const derived=Buffer.from(hkdfSync("sha256",Buffer.from(key,"base64"),salt,"GameShelf/snapshot/envelope/v1",32));
  const digest=bytes=>createHash("sha256").update(bytes).digest();
  function seal(type,bytes){
    const header=Buffer.alloc(46);
    header[0]=1;
    header[1]=type;
    salt.copy(header,2);
    header.writeUInt32BE(1,18);
    header.writeUInt32BE(payload.length,22);
    header.writeUInt32BE(payload.length,26);
    header.writeUInt32BE(type-1,30);
    const iv=randomBytes(12);
    iv.copy(header,34);
    const cipher=createCipheriv("aes-256-gcm",derived,iv);
    cipher.setAAD(Buffer.concat([identity,header]));
    return Buffer.concat([header,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
  }
  const block=seal(1,payload),summary=Buffer.alloc(16);
  counts.forEach((n,i)=>summary.writeUInt32BE(n,i*4));
  const commitment=digest(digest(wrongSet?seal(1,payload):block));
  return {manifest:seal(2,Buffer.concat([summary,commitment])),blocks:[block]};
}

const readFixture=bundle=>openSnapshot(bundle,{...context,rowBudget:2000000});

test("a valid authenticated root must describe the exact sealed set, format and raw counts",async()=>{
  const run=await sample(),text=encodeSnapshot(run);
  const valid=fixture(text);
  await restored(valid,run,{...context,rowBudget:2000000});
  for(const counters of [[2,2,3,3],[1,3,3,3],[1,2,4,3],[1,2,3,2]])
    await rejected(readFixture(fixture(text,counters)));
  await rejected(readFixture(fixture(text,undefined,true)));
  await restored(valid,run,{...context,rowBudget:2000000});
});

test("authenticated input still needs strict UTF-8, canonical v1, valid business evidence and scope",async()=>{
  const run=await sample(),text=encodeSnapshot(run);
  const bytes=Buffer.from(text),offset=bytes.indexOf("春季");
  assert(offset>=0);
  bytes[offset]=255;
  const invalid=JSON.parse(text);
  invalid.run.prices.coverage.missingGames++;
  const foreign=structuredClone(run);
  foreign.scope.account="another";
  const previous=await sample({now:at-86400000});
  for(const value of [bytes,"\uFEFF"+text,text+" ",text.replace('"formatVersion":1','"formatVersion":2'),
    JSON.stringify(invalid),encodeSnapshot(foreign),encodeSnapshot(previous)]){
    await rejected(readFixture(fixture(value)));
  }
});

test("an open pins the trusted scope and all supplied rows before its first await",async()=>{
  const run=await sample(),bundle=await sealSnapshot(run,context);
  const settings=structuredClone(context);
  const pending=openSnapshot(bundle,settings);
  settings.scope.account="different";
  bundle.manifest.fill(0);
  bundle.blocks.at(-1).fill(0);
  const {run:copy,candidate}=await pending;
  assert(isDeepStrictEqual(copy,run)&&candidate);
  await rejected(openSnapshot(bundle,context));
});

test("accessors and extra hidden identity or envelope fields cannot supply input",async()=>{
  const bundle=await sealSnapshot(await sample(),context);
  let reads=0;
  for(const target of ["scope","bundle","blocks"]){
    const options=structuredClone(context),copy=structuredClone(bundle);
    const [obj,k]=target==="scope"?[options.scope,"account"]:target==="bundle"?[copy,"manifest"]:[copy.blocks,0];
    const value=obj[k];
    Object.defineProperty(obj,k,{get(){reads++;return value;}});
    await rejected(openSnapshot(copy,options));
    Object.defineProperty(obj,k,{value});
    Object.defineProperty(obj,"extra",{value:true});
    await rejected(openSnapshot(copy,options));
  }
  assert.equal(reads,0);
});
