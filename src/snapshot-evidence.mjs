// Local, append-only registration order. Neither the collection clock nor
// the daily winner orders this index. A page includes unfinished attempts.
import {readSnapshot,snapshotAttemptKey,snapshotBlob,snapshotContext,transferEvidence,validSnapshotId} from "./snapshot-store.mjs";
import {recoverLocator,sealLocator,snapshotIndexKeys} from "./snapshot-publication.mjs";
import {age,retained,windowForDay,withinWindow} from "./snapshot-retention.mjs";

const encoder=new TextEncoder();
const positive=n=>Number.isSafeInteger(n)&&n>0;
const maxPage=20;
class Failure extends Error {}
function check(ok,status="corrupt"){
  if(!ok)throw new Failure(status);
}
function current(ctx){
  let revision;
  try{revision=ctx.account();}catch{}
  check(revision===ctx.scope.account,"account_changed");
}
function failure(error,ctx){
  if(ctx){
    try{current(ctx);}catch{return {status:"account_changed"};}
  }
  return {status:error instanceof Failure?error.message:ctx?"unconfirmed":"invalid"};
}

async function context(db,options){
  const base=snapshotContext(options);
  current(base);
  const {clock=Date.now}=options;
  check(typeof clock==="function","invalid");
  return {...base,db,clock,retained:options[retained]===true,...await snapshotIndexKeys(base,true)};
}

async function query(ctx,sql,...args){
  current(ctx);
  let result;
  try{result=await ctx.db.prepare(sql).bind(...args).all();}catch{}
  current(ctx);
  check(result?.success===true&&Array.isArray(result.results),"unconfirmed");
  return result.results;
}

// Per-day dense sequences avoid interpreting interleaved dates as holes.
// The independent tail survives removal of the last (or only) locator.
// 0005 installs the active revision view last. Until then, indexed
// access cannot proceed with only a subset of the write guards.
async function head(ctx){
  // A sealed first locator is stable across appends and completions, but
  // has a fresh nonce when a whole day is rebuilt with reused sequences.
  const extra=ctx.anchor?`(SELECT CASE WHEN typeof(reference)='blob' AND length(reference) BETWEEN 29 AND 284
      THEN hex(reference) END FROM snapshot_evidence
    WHERE scope=d.scope AND archive_day=d.archive_day AND seq=1) AS anchor,`:
    ctx.retained?"date('now','+8 hours') AS today,":"";
  const rows=await query(ctx,`SELECT r.revision,r.edits,d.last_seq,d.damaged,${extra}
      (SELECT seq FROM snapshot_inventory WHERE scope=? AND archive_day=? ORDER BY seq DESC LIMIT 1) AS tail
    FROM snapshot_active_revision r LEFT JOIN snapshot_evidence_days d ON d.scope=? AND d.archive_day=?`,ctx.scopeId,ctx.date,ctx.scopeId,ctx.date);
  const row=rows[0];
  check(rows.length<=1,"unconfirmed");
  check(row?.revision===ctx.revision,"account_changed");
  check(Number.isSafeInteger(row.edits)&&row.edits>=0);
  check(row.last_seq===row.tail&&(row.tail===null?row.damaged===null:positive(row.tail)&&row.damaged===0),
    "incomplete_index");
  if(ctx.anchor){
    check(row.tail===null||typeof row.anchor==="string"&&row.anchor.length>=58&&row.anchor.length<=568,
      "incomplete_index");
  }else if(ctx.retained){
    const range=windowForDay(row.today);
    check(range,"unconfirmed");
    const status=age(ctx.date,range);
    check(status==="retained",status);
  }
  return {last:row.tail??0,edits:row.edits,anchor:row.anchor};
}

async function confirm(ctx,before){
  const after=await head(ctx);
  check(after.last>=before.last,"incomplete_index");
  check(after.edits===before.edits&&(!before.last||before.anchor===after.anchor),"unconfirmed");
  current(ctx);
}

// Only decimal positions are public. Authenticate the query parameters or
// exact sealed identity, never a bearer capability independent of account().
function message(ctx,type,positions,fields){
  return encoder.encode(JSON.stringify([1,type,ctx.scopeId,ctx.revision,ctx.date,...positions,...fields]));
}
async function sign(ctx,type,positions,fields){
  const bytes=await crypto.subtle.sign("HMAC",ctx.tokenKey,message(ctx,type,positions,fields));
  const mac=Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
  return [...positions,mac].join(".");
}
function parse(value,n){
  check(typeof value==="string"&&value.length<=98,"invalid");
  const pieces=value.split("."),mac=pieces.pop(),positions=pieces.map(Number);
  check(positions.length===n&&positions.every((p,i)=>positive(p)&&String(p)===pieces[i])&&
    validSnapshotId(mac),"invalid");
  return {positions,signature:Uint8Array.from(mac.match(/../g),s=>parseInt(s,16))};
}
async function verify(ctx,type,{signature,positions},fields){
  check(await crypto.subtle.verify("HMAC",ctx.tokenKey,signature,message(ctx,type,positions,fields)),"invalid");
}

async function locate(ctx,row){
  check(row.scope===ctx.scopeId&&row.archive_day===ctx.date&&row.revision===ctx.revision&&
    row.version===1&&positive(row.seq)&&validSnapshotId(row.attempt)&&validSnapshotId(row.envelope)&&
    positive(row.size)&&row.size>=29&&row.size<=284);
  if(row.ready===null)check(row.staged_day===null&&row.staged_envelope===null);
  else check((row.ready===0||row.ready===1)&&row.staged_day===ctx.date&&row.staged_envelope===row.envelope);
  try{
    const reference=snapshotBlob(row.reference,row.size);
    return await recoverLocator(ctx,{...row,reference},row.seq);
  }catch{throw new Failure("corrupt");}
}
export const referenceFor=(ctx,row)=>sign(ctx,"round",[row.seq],[row.attempt,row.envelope]);

export async function listEvidence(db,options){
  let ctx;
  try{
    const {limit=10,cursor}=options;
    check(positive(limit)&&limit<=maxPage,"invalid");
    const token=cursor==null?null:parse(cursor,2);
    ctx=await context(db,options);
    ctx.anchor=ctx.retained;
    if(token&&!ctx.anchor)await verify(ctx,"page",token,[limit]);
    const before=await head(ctx);
    const fields=ctx.anchor?[limit,before.anchor]:[limit];
    if(token&&ctx.anchor)await verify(ctx,"page",token,fields);
    const [upper,last]=token?.positions??[before.last,null];
    check(!token||last>1&&last<=upper&&upper<=before.last,"incomplete_index");
    const start=token?last-1:upper;
    const rows=await query(ctx,`SELECT * FROM snapshot_inventory
      WHERE scope=? AND archive_day=? AND seq<=? ORDER BY seq DESC LIMIT ?`,
      ctx.scopeId,ctx.date,start,limit);
    check(rows.length===Math.min(start,limit),"incomplete_index");
    const items=[];
    for(const [i,row] of rows.entries()){
      check(row.seq===start-i,"incomplete_index");
      await locate(ctx,row);
      const state=row.ready===null?"pending":row.ready?"ready_unverified":"staging";
      items.push({sequence:row.seq,state,reference:await referenceFor(ctx,row)});
    }
    const end=start-items.length+1;
    const nextCursor=end>1?await sign(ctx,"page",[upper,end],fields):null;
    await confirm(ctx,before);
    // No assertion about unindexed 0002/0003 attempts, even on empty days.
    return {status:"ok",coverage:"unknown",upper,items,nextCursor};
  }catch(error){return failure(error,ctx);}
}

function guard(ctx,seq,edits){
  return {revision:ctx.revision,scopeId:ctx.scopeId,seq,edits,retained:ctx.retained};
}

// Only this conditional insert allocates a position. The trigger advances
// its tail in the same statement. A zero-row result may also be an exact
// replay, another writer winning this slot, or a legacy reservation.
async function register(ctx){
  const {scopeId,date,revision,attempt,envelopeId}=ctx;
  let before=await head(ctx);
  for(let tries=0;tries<8;tries++){
    const seq=before.last+1;
    check(positive(seq),"unconfirmed");
    const reference=await sealLocator(ctx,attempt,seq);
    current(ctx);
    try{
      await ctx.db.prepare(`INSERT INTO snapshot_evidence
        (scope,archive_day,seq,revision,version,attempt,envelope,reference)
        SELECT ?,?,?,r.revision,1,?,?,? FROM snapshot_revisions r
        WHERE r.seq=(SELECT max(seq) FROM snapshot_revisions) AND r.revision=? AND r.edits=?
          AND COALESCE((SELECT CASE WHEN damaged=0 THEN last_seq ELSE -1 END FROM snapshot_evidence_days
            WHERE scope=? AND archive_day=?),0)=?
          AND NOT EXISTS (SELECT 1 FROM snapshot_attempts WHERE attempt=? AND (envelope<>? OR archive_day<>?))${ctx.retained?withinWindow("?"):""}
        ON CONFLICT DO NOTHING`).bind(scopeId,date,seq,attempt,envelopeId,reference,revision,before.edits,
          scopeId,date,before.last,attempt,envelopeId,date,...(ctx.retained?[date]:[])).run();
    }catch{} // Never infer commit status from an acknowledgement.
    const rows=await query(ctx,"SELECT * FROM snapshot_inventory WHERE attempt=?",attempt);
    const after=await head(ctx);
    check(after.edits===before.edits&&rows.length<=1,"unconfirmed");
    if(rows.length){
      const row=rows[0];
      check(row.scope===scopeId&&row.attempt===attempt&&row.envelope===envelopeId&&row.archive_day===date,"conflict");
      check(row.seq<=after.last&&await locate(ctx,row)===ctx.attemptId);
      return {before:after,reference:await referenceFor(ctx,row),registration:guard(ctx,row.seq,after.edits)};
    }
    const reserved=await query(ctx,"SELECT envelope,archive_day FROM snapshot_attempts WHERE attempt=?",attempt);
    check(!reserved.length||reserved[0].envelope===envelopeId&&reserved[0].archive_day===date,"conflict");
    check(after.last>before.last,"unconfirmed");
    before=after;
  }
  throw new Failure("unconfirmed");
}

async function read(ctx,token,finish){
  const before=await head(ctx),[seq]=token.positions;
  const rows=await query(ctx,"SELECT * FROM snapshot_inventory WHERE scope=? AND archive_day=? AND seq=?",
    ctx.scopeId,ctx.date,seq);
  check(rows.length===1&&seq<=before.last&&rows[0].seq===seq,"invalid");
  const row=rows[0];
  await verify(ctx,"round",token,[row.attempt,row.envelope]);
  const attemptId=await locate(ctx,row);
  let result={status:"pending"};
  if(row.ready!==null){
    const options={...ctx,attemptId,envelopeId:row.envelope,reportAt:ctx.clock()};
    if(row.ready){
      result=await readSnapshot(ctx.db,options);
      if(result.status==="ok")result.ready=true;
    }else{
      result=await transferEvidence(ctx.db,options,null,{registration:guard(ctx,seq,before.edits),finish});
      if(finish&&result.status==="write_failed")return read(ctx,token,false);
    }
    if(result.status==="missing"||result.status==="conflict")throw new Failure("corrupt");
  }
  await confirm(ctx,before);
  return result;
}

async function access(db,options,finish){
  let ctx;
  try{
    const token=parse(options.reference,1);
    ctx=await context(db,options);
    return await read(ctx,token,finish);
  }catch(error){return failure(error,ctx);}
}

export function readEvidence(db,options){
  return access(db,options,false);
}

export function recoverEvidence(db,options){
  return access(db,options,true);
}

// Explicitly link a known v1 package. Never search for a matching owner,
// create a new package, or publish as a side effect of this operation.
export async function registerStoredEvidence(db,options){
  let ctx;
  try{
    const {attemptId,envelopeId,reportAt}=options;
    ctx={...await context(db,options),attemptId,envelopeId,reportAt};
    const stored=await readSnapshot(db,ctx);
    if(stored.status!=="ok")return stored;
    ctx.attempt=await snapshotAttemptKey(ctx);
    const {reference,registration}=await register(ctx);
    const result=await read(ctx,parse(reference,1),false);
    if(result.status!=="ok")return result;
    return {status:"ok",reference,sequence:registration.seq,candidate:result.candidate};
  }catch(error){return failure(error,ctx);}
}

export async function stageEvidence(db,pack,options){
  let ctx,saved;
  try{
    check(pack!=null,"invalid");
    const result=await transferEvidence(db,options,pack,{async register(pinned){
      ctx={...pinned,retained:options[retained]===true,...await snapshotIndexKeys(pinned,true)};
      saved=await register(ctx);
      return saved.registration;
    }});
    if(!saved||result.status==="account_changed")return result;
    const {reference,before,registration}=saved;
    // No additional writes on an ambiguous acknowledgement. Check the
    // actual reservation and authenticate any completed blocks from disk.
    if(result.status==="write_failed"){
      const actual=await read({...ctx,clock:()=>ctx.reportAt},parse(reference,1),false);
      if(actual.status==="account_changed")return actual;
      return {...actual,reference,sequence:registration.seq};
    }
    await confirm(ctx,before);
    return {...result,reference,sequence:registration.seq};
  }catch(error){return failure(error,ctx);}
}
