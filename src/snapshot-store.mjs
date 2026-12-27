import {vaultBytes} from "./vault.mjs";
import {openSnapshot,sealSnapshot,snapshotLimits} from "./snapshot-envelope.mjs";
import {validateScope} from "./snapshot-validation.mjs";
import {timestamp} from "./values.mjs";
import {withinWindow} from "./snapshot-retention.mjs";

// Storage policy is narrower than the offline envelope format. The reader
// accepts older declared strides if every actual row fits this store.
const writeBudget=524288,maxBlob=writeBudget-snapshotLimits.reserve;
const maxBytes=6*1024*1024,maxParts=40;
const {manifestBytes,overhead}=snapshotLimits;
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
const fingerprint=async manifest=>hex(await crypto.subtle.digest("SHA-256",manifest));
const validId=id=>typeof id==="string"&&/^[0-9a-f]{64}$/.test(id);
const validDate=s=>typeof s==="string"&&s.length===10&&Number.isFinite(timestamp(s+"T00:00:00Z"));
const sizeOk=(n,max)=>Number.isSafeInteger(n)&&n>0&&n<=max;

class Failure extends Error {}
function requireState(ok,status="corrupt"){
  if(!ok)throw new Failure(status);
}

function field(obj,k){
  const prop=Object.getOwnPropertyDescriptor(obj,k);
  requireState(prop?.enumerable&&Object.hasOwn(prop,"value"),"invalid");
  return prop.value;
}

function current(ctx){
  let revision;
  try{revision=ctx.account();}catch{}
  requireState(revision===ctx.scope.account,"account_changed");
}

// account() must synchronously return a fresh opaque revision after every
// switch, including a switch back. Never consult a stored row for identity.
export function validSnapshotName(s){
  return typeof s==="string"&&s.length>0&&s.length<=256&&s.trim()===s&&
    !/\p{Surrogate}/u.test(s)&&encoder.encode(s).length<=256;
}

export function snapshotContext({scope,account,key,date}){
  requireState(Object.getPrototypeOf(scope)===Object.prototype&&Reflect.ownKeys(scope).length===6,"invalid");
  const copy=Object.fromEntries(Object.keys(scope).map(k=>[k,field(scope,k)]));
  validateScope(copy);
  requireState(validSnapshotName(copy.account),"invalid");
  requireState(typeof account==="function"&&typeof key==="string"&&validDate(date),"invalid");
  return {scope:copy,account,key,date};
}

function context({scope,account,key,date,attemptId,reportAt},envelopeId){
  const base=snapshotContext({scope,account,key,date});
  requireState(validSnapshotName(attemptId),"invalid");
  if(envelopeId!==undefined)requireState(validId(envelopeId)&&Number.isSafeInteger(reportAt)&&
    Number.isFinite(new Date(reportAt).getTime()),"invalid");
  const ctx={...base,attemptId,reportAt,envelopeId};
  current(ctx);
  return ctx;
}

// The unique reservation spans dates. An attempt cannot silently move to
// another archive day. Only an opaque, fixed-width token enters the database.
async function lookupKey({scope,key,attemptId}){
  const material=await crypto.subtle.importKey("raw",await vaultBytes(key),"HKDF",false,["deriveBits"]);
  const {version,account,source,market,currency,group}=scope;
  const info=encoder.encode(JSON.stringify([version,account,source,market,currency,group,attemptId]));
  return hex(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",info,
    salt:encoder.encode("GameShelf/snapshot/attempt/v1")},material,256));
}

const byteLength=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),"byteLength").get;
// One D1 value at a time. Never coerce a numeric array before validating
// its length, own elements and byte range. Copy only the visible view.
function blob(value,length){
  requireState(sizeOk(length,maxBlob));
  if(Array.isArray(value)){
    requireState(value.length===length);
    const bytes=new Uint8Array(length);
    for(let i=0;i<length;i++){
      requireState(Object.hasOwn(value,i));
      const n=value[i];
      requireState(Number.isInteger(n)&&n>=0&&n<=255);
      bytes[i]=n;
    }
    return bytes;
  }
  if(value instanceof ArrayBuffer)value=new Uint8Array(value);
  requireState(value instanceof Uint8Array&&ArrayBuffer.isView(value)&&byteLength.call(value)===length);
  const copy=new Uint8Array(value);
  requireState(copy.length===length);
  return copy;
}

const number=(bytes,offset)=>new DataView(bytes.buffer,bytes.byteOffset,bytes.length).getUint32(offset);
function layout(manifest){
  const count=number(manifest,18),total=number(manifest,22),stride=number(manifest,26);
  requireState(manifest[0]===1&&manifest[1]===2&&sizeOk(count,maxParts)&&number(manifest,30)===count&&
    sizeOk(total,maxBytes)&&sizeOk(stride,snapshotLimits.rowBudget-snapshotLimits.reserve-overhead)&&
    stride>=manifestBytes-overhead&&Math.ceil(total/stride)===count&&Math.min(total,stride)+overhead<=maxBlob);
  return {count,length:i=>Math.min(stride,total-i*stride)+overhead};
}

// Pin caller-owned data before any awaits, preserving arbitrary block order.
function capture(pack){
  requireState(Object.getPrototypeOf(pack)===Object.prototype&&Reflect.ownKeys(pack).length===3);
  const source=field(pack,"blocks"),root=field(pack,"manifest");
  requireState(root instanceof Uint8Array);
  const manifest=blob(root,manifestBytes),{count,length}=layout(manifest);
  const blocks=new Array(count);
  requireState(Array.isArray(source)&&source.length===count&&Reflect.ownKeys(source).length===count+1);
  for(let i=0;i<count;i++){
    const part=field(source,i);
    requireState(part instanceof Uint8Array&&part.length>=overhead);
    const index=number(part,30);
    requireState(index<count&&!blocks[index]);
    blocks[index]=blob(part,length(index));
  }
  return {manifest,blocks};
}

// Call once per attempt. On any ambiguous write, retry stageSnapshot with
// these same bytes and keep envelopeId independently for subsequent reads.
export async function prepareSnapshot(run,options){
  try{
    const ctx=context(options),{rowBudget=writeBudget}=options;
    requireState(sizeOk(rowBudget,writeBudget),"invalid");
    const bundle=await sealSnapshot(run,{...ctx,rowBudget});
    layout(bundle.manifest);
    const envelopeId=await fingerprint(bundle.manifest);
    current(ctx);
    return {envelopeId,...bundle};
  }catch(error){
    throw Error(error instanceof Failure&&error.message==="account_changed"?
      "Snapshot account changed":"Invalid snapshot attempt");
  }
}

// Each call transfers at most one BLOB. A thrown/negative acknowledgement
// has unknown commit status and never permits another write in this call.
async function query(ctx,method,sql,...args){
  current(ctx);
  let result;
  try{result=await ctx.db.prepare(sql).bind(...args)[method]();}catch{}
  current(ctx);
  if(method==="run"){
    const changes=result?.meta?.changes;
    requireState(result?.success===true&&(changes===0||changes===1),"write_failed");
    return changes;
  }
  requireState(result?.success===true&&Array.isArray(result.results),"read_failed");
  return result.results;
}

async function reservation(ctx){
  const rows=await query(ctx,"all",`SELECT envelope,archive_day,version,parts,ready,
    CASE WHEN typeof(manifest)='blob' AND length(manifest)=110 THEN manifest END AS manifest
    FROM snapshot_attempts WHERE attempt=?`,ctx.attempt);
  requireState(rows.length,"missing");
  const row=rows[0];
  requireState(rows.length===1&&validId(row.envelope)&&validDate(row.archive_day)&&
    row.version===1&&(row.ready===0||row.ready===1));
  const manifest=blob(row.manifest,manifestBytes),plan=layout(manifest);
  requireState(plan.count===row.parts&&await fingerprint(manifest)===row.envelope);
  requireState(row.envelope===ctx.envelopeId&&row.archive_day===ctx.date,"conflict");
  return {manifest,plan,ready:row.ready};
}

async function restore(ctx,{manifest,plan},unfinished=false){
  // Inspect all outer keys, including one excess row, before fetching data.
  const meta=await query(ctx,"all",`SELECT envelope,part,length(payload) AS size FROM snapshot_blocks
    WHERE attempt=? LIMIT ?`,ctx.attempt,maxParts+1);
  requireState(meta.length<=plan.count);
  const seen=new Set();
  for(const {part,envelope,size} of meta){
    requireState(Number.isInteger(part)&&part>=0&&part<plan.count&&!seen.has(part)&&
      envelope===ctx.envelopeId&&size===plan.length(part));
    seen.add(part);
  }
  requireState(meta.length===plan.count,unfinished?"incomplete":"corrupt");
  const blocks=[];
  for(let i=0;i<plan.count;i++){
    const size=plan.length(i);
    const rows=await query(ctx,"all",`SELECT part,
      CASE WHEN typeof(payload)='blob' AND length(payload)=? THEN payload END AS payload
      FROM snapshot_blocks WHERE attempt=? AND envelope=? AND part=?`,size,ctx.attempt,ctx.envelopeId,i);
    requireState(rows.length===1&&rows[0].part===i);
    const bytes=blob(rows[0].payload,size);
    // openSnapshot sorts by the inner index. Check the outer binding first.
    requireState(number(bytes,30)===i);
    blocks.push(bytes);
  }
  try{return await openSnapshot({manifest,blocks},ctx);}
  catch{throw new Failure("corrupt");}
}

// The indexed path also pins the exact 0004 registration inside each write,
// including when a switch occurs between binding and executing the SQL.
function fence(ctx,registration){
  if(!registration)return {condition:"",args:[]};
  const {revision,scopeId,seq,edits}=registration;
  return {condition:` AND EXISTS (
    SELECT 1 FROM snapshot_evidence e
    JOIN snapshot_evidence_days d ON d.scope=e.scope AND d.archive_day=e.archive_day
    JOIN snapshot_revisions r ON r.revision=e.revision AND r.seq=(SELECT max(seq) FROM snapshot_revisions)
    WHERE e.scope=? AND e.archive_day=? AND e.seq=? AND e.attempt=? AND e.envelope=?
      AND r.revision=? AND r.edits=? AND d.damaged=0 AND d.last_seq>=e.seq${registration.retained?withinWindow("e.archive_day"):""})`,
    args:[scopeId,ctx.date,seq,ctx.attempt,ctx.envelopeId,revision,edits]};
}

async function transfer(db,options,pack,write,index){
  let ctx;
  try{
    const envelopeId=write?field(pack,"envelopeId"):options.envelopeId;
    requireState(validId(envelopeId),"invalid");
    ctx=context(options,envelopeId);
    ctx.db=db;
    let bundle;
    if(write){
      requireState(options.envelopeId===undefined||options.envelopeId===envelopeId,"conflict");
      // Never let an invalid or foreign package reserve a fresh attempt.
      try{
        bundle=capture(pack);
        requireState(await fingerprint(bundle.manifest)===envelopeId);
        await openSnapshot(bundle,ctx);
      }catch{throw new Failure("invalid");}
    }
    ctx.attempt=await lookupKey(ctx);
    const ids=[ctx.attempt,envelopeId];
    // Pin and authenticate the exact bytes before a durable registration.
    // An interrupted writer can never leave a new anonymous reservation.
    const registration=write&&index?await index.register(ctx):index?.registration;
    const {condition,args}=fence(ctx,registration);
    if(write){
      const values=registration?"SELECT ?,?,?,1,?,?,? WHERE 1"+condition:"VALUES(?,?,?,1,?,?,?)";
      await query(ctx,"run",`INSERT INTO snapshot_attempts
        (attempt,envelope,archive_day,version,parts,manifest,created_ms)
        ${values} ON CONFLICT(attempt) DO NOTHING`,
        ...ids,ctx.date,bundle.blocks.length,bundle.manifest.buffer,Date.now(),...args);
    }
    const row=await reservation(ctx);
    requireState(row.ready||write||index,"incomplete");
    if(!row.ready&&write){
      // Concurrent identical writers may fill gaps. Immutable conflicts
      // are checked against the exact manifest by the readback below.
      for(const [i,bytes] of bundle.blocks.entries()){
        await query(ctx,"run",`INSERT INTO snapshot_blocks (attempt,envelope,part,payload)
          SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM snapshot_attempts
            WHERE attempt=? AND envelope=? AND ready=0)${condition}
          ON CONFLICT(attempt,part) DO NOTHING`,...ids,i,bytes.buffer,...ids,...args);
      }
    }
    const result=await restore(ctx,row,!row.ready&&!write);
    const finish=write||index?.finish;
    if(!row.ready&&finish){
      // Only a full database round trip earns the staging marker. Another
      // writer of precisely this package may have completed it meanwhile.
      const changed=await query(ctx,"run",`UPDATE snapshot_attempts SET ready=1
        WHERE attempt=? AND envelope=? AND ready=0 AND parts=(
          SELECT count(*) FROM snapshot_blocks WHERE attempt=?)${condition}`,...ids,ctx.attempt,...args);
      if(!changed)requireState((await reservation(ctx)).ready,"write_failed");
    }
    current(ctx);
    return {status:"ok",...result,...(index?{ready:!!(row.ready||finish)}:{})};
  }catch(error){
    if(ctx){
      try{current(ctx);}catch{return {status:"account_changed"};}
    }
    if(index&&!(error instanceof Failure))throw error;
    return {status:error instanceof Failure?error.message:"invalid"};
  }
}

export function stageSnapshot(db,pack,options){
  return transfer(db,options,pack,true);
}

// Internal verifier with caller-supplied identity. Use the protected daily
// or evidence reader to authorize delivery against the database revision.
export function readSnapshot(db,options){
  return transfer(db,options,null,false);
}

// Internal evidence adapter. Also verifies a complete set of blocks left just
// before ready. Only an explicit finish request may promote such a set.
export function transferEvidence(db,options,pack,index){
  return transfer(db,options,pack,pack!==null,index);
}

export {lookupKey as snapshotAttemptKey,blob as snapshotBlob,validId as validSnapshotId};
