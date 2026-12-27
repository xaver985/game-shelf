import {vaultBytes} from "./vault.mjs";
import {decodeSnapshot,encodeSnapshot,isOfficialCandidate} from "./snapshot-codec.mjs";
import {shape,validateScope} from "./snapshot-validation.mjs";
import {check,timestamp} from "./values.mjs";

const encoder=new TextEncoder();
const calendar=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
const version=1,data=1,root=2;
const info=encoder.encode("GameShelf/snapshot/envelope/v1");
const header=46,tag=16,overhead=header+tag,summaryBytes=16,digestBytes=32;

// Binary rows, no base64. The reserve is a policy allowance for future keys,
// indexes within a row and storage overhead, not a measured database cost.
export const snapshotLimits=Object.freeze({
  rowBudget:2000000,reserve:256,overhead,manifestBytes:overhead+summaryBytes+digestBytes,
  maxBlocks:4096,maxBytes:16*1024*1024
});
const {reserve,manifestBytes,maxBlocks,maxBytes}=snapshotLimits;

function field(obj,name){
  const property=Object.getOwnPropertyDescriptor(obj,name);
  check(property?.enumerable&&Object.hasOwn(property,"value"));
  return property.value;
}

// Bound large strings, sparse arrays and repeated subtrees before the
// v1 codec builds a projection. This lower bound never decides a split.
function preflight(value,left,depth=0){
  left-=typeof value==="string"?value.length+2:1;
  check(left>=0&&depth<=20);
  if(!value||typeof value!=="object")return left;
  if(value instanceof Map){
    check(value.size<=left);
    for(const [k,v] of Map.prototype.entries.call(value)){
      left=preflight(k,left,depth+1);
      left=preflight(v,left,depth+1);
    }
  }else if(Array.isArray(value)){
    check(value.length<=left);
    for(let i=0;i<value.length;i++)left=preflight(field(value,i),left,depth+1);
  }else{
    for(const k of Object.keys(value))left=preflight(field(value,k),left-k.length-3,depth+1);
  }
  return left;
}

function identifier(value){
  check(typeof value==="string"&&value.length>0&&value.length<=256&&value===value.trim()&&
    !/\p{Surrogate}/u.test(value)&&encoder.encode(value).length<=256);
}

function context({key,scope,date,attemptId,rowBudget=snapshotLimits.rowBudget}){
  check(Number.isSafeInteger(rowBudget)&&rowBudget<=snapshotLimits.rowBudget&&rowBudget>=reserve+manifestBytes);
  identifier(attemptId);
  check(typeof date==="string"&&date.length===10&&Number.isFinite(timestamp(date+"T00:00:00Z")));
  // Pin the caller's expectation before the first await. Neither the stored
  // bytes nor a historical success may supply any part of this identity.
  check(Object.getPrototypeOf(scope)===Object.prototype&&Reflect.ownKeys(scope).length===6);
  const expected=Object.fromEntries(Object.keys(scope).map(k=>[k,field(scope,k)]));
  validateScope(expected);
  identifier(expected.account);
  const {account,source,market,currency,group,version:scopeVersion}=expected;
  const aad=encoder.encode(JSON.stringify([scopeVersion,account,source,market,currency,group,date,attemptId]));
  return {key,scope:expected,date,aad,capacity:rowBudget-reserve-overhead};
}

// Called only on validated v1 runs. Even a failed run that crossed midnight
// belongs to the Beijing day it started. Eligibility is checked separately.
function summary(run,{scope,date}){
  check(Object.keys(scope).every(k=>scope[k]===run.scope[k])&&calendar.format(Date.parse(run.startedAt))===date);
  const {prices}=run;
  const raw=prices?.batches.reduce((n,b)=>n+(b.rawOffers??0),0)??0;
  check(raw<=0xffffffff);
  const result=new Uint8Array(summaryBytes),view=new DataView(result.buffer);
  view.setUint32(0,1); // plaintext format, independent of envelope and scope versions
  view.setUint32(4,prices?.games.length??0);
  view.setUint32(8,raw);
  view.setUint32(12,prices?.coverage.validOffers??0);
  return result;
}

async function derive(key,salt){
  const material=await crypto.subtle.importKey("raw",await vaultBytes(key),"HKDF",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"HKDF",salt,info,hash:"SHA-256"},material,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}

const digest=async bytes=>new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
const equal=(a,b)=>a.length===b.length&&a.every((value,i)=>value===b[i]);
function join(a,b){
  const bytes=new Uint8Array(a.length+b.length);
  bytes.set(a);
  bytes.set(b,a.length);
  return bytes;
}

// Every header is authenticated with the same independently supplied context.
// Integers are unsigned, big-endian and fixed-width across digit boundaries.
// version | type | salt[16] | count | total | stride | index | IV[12]
function parameters(aad,row){
  return {name:"AES-GCM",iv:row.subarray(34,header),additionalData:join(aad,row.subarray(0,header))};
}

async function encrypt(key,aad,layout,type,index,plain){
  const row=new Uint8Array(plain.length+overhead);
  row.set(layout);
  row[1]=type;
  new DataView(row.buffer).setUint32(30,index);
  crypto.getRandomValues(row.subarray(34,header));
  const cipher=await crypto.subtle.encrypt(parameters(aad,row),key,plain);
  check(cipher.byteLength===plain.length+tag);
  row.set(new Uint8Array(cipher),header);
  return row;
}

// Encrypt one attempt. Reusing an attempt ID never reuses a package key.
// The manifest commits to the digest of the ordered, fixed-size row digests,
// keeping its own size constant without a second copy of all the ciphertext.
export async function sealSnapshot(run,options){
  try{
    const ctx=context(options),{capacity:stride,aad}=ctx;
    const limit=Math.min(maxBytes,stride*maxBlocks);
    preflight(run,limit);
    const text=encodeSnapshot(run);
    check(text.length<=limit);
    const bytes=encoder.encode(text),total=bytes.length,count=Math.ceil(total/stride);
    check(total<=maxBytes&&count<=maxBlocks);
    const counts=summary(run,ctx);
    const layout=new Uint8Array(30),view=new DataView(layout.buffer);
    layout[0]=version;
    const salt=crypto.getRandomValues(layout.subarray(2,18));
    view.setUint32(18,count);
    view.setUint32(22,total);
    view.setUint32(26,stride);
    const key=await derive(ctx.key,salt);
    const blocks=[],hashes=new Uint8Array(count*digestBytes);
    for(let i=0;i<count;i++){
      const row=await encrypt(key,aad,layout,data,i,bytes.subarray(i*stride,(i+1)*stride));
      hashes.set(await digest(row),i*digestBytes);
      blocks.push(row);
    }
    const manifest=await encrypt(key,aad,layout,root,count,join(counts,await digest(hashes)));
    return {manifest,blocks};
  }catch{throw Error("Invalid snapshot envelope");}
}

const byteLength=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),"byteLength").get;
function binary(value,limit){
  check(value instanceof Uint8Array&&ArrayBuffer.isView(value)&&byteLength.call(value)<=limit);
  // Own the bytes used for both digest and decryption, including Buffer views.
  const copy=new Uint8Array(value);
  check(copy.length<=limit);
  return copy;
}

function layoutOf(manifest,blocks,capacity){
  check(manifest.length===manifestBytes&&manifest[0]===version&&manifest[1]===root);
  const view=new DataView(manifest.buffer);
  const count=view.getUint32(18),total=view.getUint32(22),stride=view.getUint32(26);
  check(total>0&&total<=maxBytes&&stride>=manifestBytes-overhead&&stride<=capacity);
  check(count===Math.ceil(total/stride)&&count<=maxBlocks&&view.getUint32(30)===count);
  check(Array.isArray(blocks)&&blocks.length===count&&Reflect.ownKeys(blocks).length===count+1);
  return {count,total,stride};
}

function orderedRows(blocks,manifest,{count,total,stride}){
  const ordered=new Array(count);
  for(let i=0;i<count;i++){
    const row=binary(field(blocks,i),stride+overhead);
    check(row[0]===version&&row[1]===data&&equal(row.subarray(2,30),manifest.subarray(2,30)));
    const index=new DataView(row.buffer).getUint32(30);
    check(index<count&&!ordered[index]&&row.length===overhead+Math.min(stride,total-index*stride));
    ordered[index]=row;
  }
  return ordered;
}

async function decrypt(key,aad,row){
  const plain=await crypto.subtle.decrypt(parameters(aad,row),key,row.subarray(header));
  return new Uint8Array(plain);
}

// The input array may be in arbitrary storage order. Only authenticated
// ordinals select positions. Nothing is decoded or returned piecemeal.
export async function openSnapshot(bundle,options){
  try{
    const ctx=context(options),{aad,scope,date}=ctx,{reportAt}=options;
    check(Number.isSafeInteger(reportAt)&&Number.isFinite(new Date(reportAt).getTime()));
    shape(bundle,"manifest blocks");
    check(Reflect.ownKeys(bundle).length===2);
    const manifest=binary(field(bundle,"manifest"),manifestBytes),blocks=field(bundle,"blocks");
    const layout=layoutOf(manifest,blocks,ctx.capacity),{count,total,stride}=layout;
    const rows=orderedRows(blocks,manifest,layout);
    const key=await derive(ctx.key,manifest.subarray(2,18));
    const proof=await decrypt(key,aad,manifest);
    const bytes=new Uint8Array(total),hashes=new Uint8Array(count*digestBytes);
    for(const [i,row] of rows.entries()){
      hashes.set(await digest(row),i*digestBytes);
      bytes.set(await decrypt(key,aad,row),i*stride);
    }
    check(equal(await digest(hashes),proof.subarray(summaryBytes)));
    // Do not strip a leading BOM or replace malformed sequences. The v1
    // decoder requires exact canonical text, including all four ordered Maps.
    const run=decodeSnapshot(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes));
    check(equal(summary(run,ctx),proof.subarray(0,summaryBytes)));
    return {run,candidate:isOfficialCandidate(run,{scope,date,reportAt})};
  }catch{throw Error("Invalid snapshot envelope");}
}
