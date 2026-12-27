import {vaultBytes} from "./vault.mjs";
import {readSnapshot,snapshotAttemptKey,snapshotBlob,snapshotContext,
  validSnapshotId,validSnapshotName} from "./snapshot-store.mjs";

// An internal reader can require the exact locator seen at the start of
// a multi-day read. This never grants access or skips authentication.
export const publicationPin=Symbol("expected publication");

const encoder=new TextEncoder();
const calendar=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
const bytes=value=>encoder.encode(JSON.stringify(value));
const outcome=status=>({status});
class Failure extends Error {}
function requireState(ok,status="corrupt"){
  if(!ok)throw new Failure(status);
}

function current(ctx){
  let revision;
  try{revision=ctx.account();}catch{}
  requireState(revision===ctx.scope.account,"account_changed");
}

function now(ctx){
  const ms=ctx.clock();
  requireState(Number.isSafeInteger(ms)&&Number.isFinite(new Date(ms).getTime()),"invalid");
  return ms;
}

async function material(key){
  return crypto.subtle.importKey("raw",await vaultBytes(key),"HKDF",false,["deriveBits","deriveKey"]);
}
const domain=(name,info)=>({name:"HKDF",hash:"SHA-256",
  salt:encoder.encode("GameShelf/snapshot/"+name+"/v1"),info:bytes(info)});
async function token(secret,name,fields){
  const data=await crypto.subtle.deriveBits(domain(name,fields),secret,256);
  return Array.from(new Uint8Array(data),n=>n.toString(16).padStart(2,"0")).join("");
}

// Local lifecycle authority only. The greatest sequence is active. A stale
// predecessor cannot append and a retired revision cannot be activated again.
export async function changeSnapshotRevision(db,options){
  const {key,previous,next}=options??{};
  if(!validSnapshotName(next)||!(previous===null||validSnapshotName(previous)))return outcome("invalid");
  let from,to;
  try{
    const secret=await material(key);
    from=previous===null?null:await token(secret,"revision",previous);
    to=await token(secret,"revision",next);
  }catch{return outcome("invalid");}
  try{
    // A known target must not reach the BEFORE INSERT guard. Check it in
    // the same statement as the predecessor, then confirm the exact pair.
    const write=await db.prepare(`INSERT INTO snapshot_revisions (revision)
      SELECT ? WHERE (SELECT revision FROM snapshot_revisions ORDER BY seq DESC LIMIT 1) IS ?
        AND NOT EXISTS (SELECT 1 FROM snapshot_revisions WHERE revision=?)
      ON CONFLICT(revision) DO NOTHING`).bind(to,from,to).run();
    requireState(write.success===true&&[0,1].includes(write.meta?.changes));
    // A lost acknowledgement is recoverable only for the exact transition
    // still at the tip. Read both identities in one view, allowing seq gaps.
    const active=await db.prepare(`SELECT r.revision,
        (SELECT revision FROM snapshot_revisions WHERE seq<r.seq ORDER BY seq DESC LIMIT 1) AS predecessor
      FROM snapshot_revisions r ORDER BY r.seq DESC LIMIT ?`).bind(1).all();
    requireState(active.success===true&&Array.isArray(active.results)&&active.results.length===1);
    const {revision,predecessor}=active.results[0];
    requireState(validSnapshotId(revision)&&(predecessor===null||validSnapshotId(predecessor)));
    if(revision===to&&predecessor===from)return outcome(write.meta.changes===1?"ok":"already_active");
    return outcome(revision===from?"conflict":"account_changed");
  }catch{return outcome("unconfirmed");}
}

// Local library attribution uses a separate domain from either locator.
export async function snapshotLibraryKey(key,scopeId){
  return crypto.subtle.deriveKey(domain("library",scopeId),await material(key),
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}

export async function snapshotIndexKeys(base,evidence=false){
  const {version,account,source,market,currency,group}=base.scope;
  const secret=await material(base.key);
  const revision=await token(secret,"revision",account);
  const scopeId=await token(secret,"scope",[version,account,source,market,currency,group]);
  const referenceKey=await crypto.subtle.deriveKey(domain(evidence?"evidence":"official",scopeId),secret,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const keys={revision,scopeId,referenceKey};
  if(evidence)keys.tokenKey=await crypto.subtle.deriveKey(domain("evidence-token",scopeId),secret,
    {name:"HMAC",hash:"SHA-256",length:256},false,["sign","verify"]);
  return keys;
}

async function context(db,options,publish){
  const base=snapshotContext(options);
  const {clock}=options;
  const {attemptId,envelopeId}=publish?options:{};
  requireState(clock===undefined||typeof clock==="function","invalid");
  if(publish)requireState(validSnapshotName(attemptId)&&validSnapshotId(envelopeId),"invalid");
  return {...base,db,...await snapshotIndexKeys(base),clock:clock??Date.now,attemptId,envelopeId};
}

// The attempt column is an opaque lookup key. Recover the original ID only
// from a sealed locator authenticated against the entire expected identity.
function parameters(ctx,iv,attempt,envelope,seq){
  const identity=[1,ctx.scopeId,ctx.date,ctx.revision,attempt,envelope];
  if(seq!==undefined)identity.push(seq);
  return {name:"AES-GCM",iv,additionalData:bytes(identity)};
}

export async function sealLocator(ctx,attempt,seq){
  const plain=encoder.encode(ctx.attemptId),reference=new Uint8Array(12+plain.length+16);
  const iv=crypto.getRandomValues(reference.subarray(0,12));
  const cipher=await crypto.subtle.encrypt(parameters(ctx,iv,attempt,ctx.envelopeId,seq),ctx.referenceKey,plain);
  reference.set(new Uint8Array(cipher),12);
  return reference.buffer;
}

export async function recoverLocator(ctx,{reference,attempt,envelope},seq){
  try{
    const args=parameters(ctx,reference.subarray(0,12),attempt,envelope,seq);
    const plain=await crypto.subtle.decrypt(args,ctx.referenceKey,reference.subarray(12));
    const attemptId=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(plain);
    requireState(validSnapshotName(attemptId)&&await snapshotAttemptKey({...ctx,attemptId})===attempt);
    return attemptId;
  }catch{throw new Failure("corrupt");}
}

// One consistent view of the active revision and the day, even when empty.
async function state(ctx){
  current(ctx);
  const result=await ctx.db.prepare(`SELECT r.revision AS active,r.edits,
      o.scope,o.archive_day,o.revision,o.version,o.attempt,o.envelope,length(o.reference) AS size,
      CASE WHEN typeof(o.reference)='blob' AND length(o.reference) BETWEEN 29 AND 284 THEN o.reference END AS reference
    FROM snapshot_revisions r LEFT JOIN snapshot_official o ON o.scope=? AND o.archive_day=?
    WHERE r.seq=(SELECT max(seq) FROM snapshot_revisions)`).bind(ctx.scopeId,ctx.date).all();
  current(ctx);
  requireState(result.success===true&&Array.isArray(result.results)&&result.results.length<=1,"unconfirmed");
  const row=result.results[0];
  requireState(row?.active===ctx.revision,"account_changed");
  requireState(Number.isSafeInteger(row.edits)&&row.edits>=0);
  if(row.scope===null)return {edits:row.edits};
  requireState(row.scope===ctx.scopeId&&row.archive_day===ctx.date&&row.revision===ctx.revision&&
    row.version===1&&validSnapshotId(row.attempt)&&validSnapshotId(row.envelope)&&
    Number.isInteger(row.size)&&row.size>=29&&row.size<=284);
  try{return {...row,reference:snapshotBlob(row.reference,row.size)};}
  catch{throw new Failure("corrupt");}
}

// readSnapshot authenticates every row and runs isOfficialCandidate on the
// decoded run. A ready diagnostic can still fail business eligibility.
async function verified(ctx,attemptId,envelopeId,official){
  const result=await readSnapshot(ctx.db,{...ctx,attemptId,envelopeId,reportAt:now(ctx)});
  if(result.status==="account_changed")throw new Failure("account_changed");
  if(result.status==="read_failed")throw new Failure("unconfirmed");
  if(!official&&["missing","incomplete"].includes(result.status))throw new Failure("not_ready");
  requireState(result.status==="ok");
  requireState(result.candidate===true,"ineligible");
  return result;
}

async function confirm(ctx,row,publish,inserted=false){
  const attemptId=await recoverLocator(ctx,row);
  const result=await verified(ctx,attemptId,row.envelope,true);
  // This final read is the delivery fence, including after a lost write ack.
  const latest=await state(ctx);
  requireState(latest.attempt===row.attempt&&latest.envelope===row.envelope&&
    latest.reference.length===row.reference.length&&latest.reference.every((b,i)=>b===row.reference[i]));
  requireState(latest.edits===row.edits,"unconfirmed");
  if(!publish)return result;
  if(attemptId!==ctx.attemptId||row.envelope!==ctx.envelopeId)return outcome("conflict");
  return outcome(inserted?"published":"already_published");
}

// No separately written side record. Normal staging never mutates verified
// bytes. Triggers bump edits on out-of-band changes during our full read.
async function claim(ctx,edits,finishedAt){
  const attempt=await snapshotAttemptKey(ctx);
  const reference=await sealLocator(ctx,attempt);
  current(ctx);
  const instant=now(ctx);
  requireState(calendar.format(instant)===ctx.date,"expired");
  requireState(instant>=Date.parse(finishedAt),"ineligible");
  try{
    const result=await ctx.db.prepare(`INSERT INTO snapshot_official
      (scope,archive_day,revision,version,attempt,envelope,reference)
      SELECT ?,a.archive_day,r.revision,1,a.attempt,a.envelope,?
      FROM snapshot_attempts a JOIN snapshot_revisions r ON r.seq=(SELECT max(seq) FROM snapshot_revisions)
      WHERE r.revision=? AND r.edits=? AND a.attempt=? AND a.envelope=? AND a.archive_day=?
        AND a.archive_day=date('now','+8 hours') AND a.version=1 AND a.ready=1
        AND a.parts=(SELECT count(*) FROM snapshot_blocks b WHERE b.attempt=a.attempt AND b.envelope=a.envelope)
      ON CONFLICT(scope,archive_day) DO NOTHING`).bind(ctx.scopeId,reference,ctx.revision,edits,
        attempt,ctx.envelopeId,ctx.date).run();
    return result.success===true&&result.meta?.changes===1;
  }catch{return false;} // The statement may have committed. Always reconcile.
}

async function access(db,options,publish){
  let ctx;
  try{
    ctx=await context(db,options,publish);
    const before=await state(ctx);
    if(!publish&&before.attempt&&options[publicationPin]!==undefined){
      const pin=options[publicationPin];
      // state() already binds scope, date, active revision and format.
      const sealed=Array.from(before.reference,b=>b.toString(16).padStart(2,"0")).join("").toUpperCase();
      requireState(before.attempt===pin.attempt&&before.envelope===pin.envelope&&sealed===pin.reference,
        "unconfirmed");
    }
    if(before.attempt)return await confirm(ctx,before,publish);
    if(!publish)return outcome("missing");
    requireState(calendar.format(now(ctx))===ctx.date,"expired");
    const {run}=await verified(ctx,ctx.attemptId,ctx.envelopeId,false);
    const inserted=await claim(ctx,before.edits,run.finishedAt);
    const winner=await state(ctx);
    // A successful commit may be acknowledged tomorrow. Reconcile before
    // distinguishing an expired attempt from an uncertain write.
    if(winner.attempt)return await confirm(ctx,winner,true,inserted);
    return outcome(calendar.format(now(ctx))===ctx.date?"unconfirmed":"expired");
  }catch(error){
    if(ctx){
      try{current(ctx);}catch{return outcome("account_changed");}
    }
    return outcome(error instanceof Failure?error.message:ctx?"unconfirmed":"invalid");
  }
}

export function publishSnapshot(db,options){
  return access(db,options,true);
}

export function readOfficialSnapshot(db,options){
  return access(db,options,false);
}
