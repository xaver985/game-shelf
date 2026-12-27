// Local, database-wide inventory for a trusted operator. Never expose this
// as an account's history. In particular a legacy attempt has no known owner.
import {snapshotContext} from "./snapshot-store.mjs";
import {snapshotIndexKeys} from "./snapshot-publication.mjs";
import {age,calendarDay,retentionWindow} from "./snapshot-retention.mjs";

const encoder=new TextEncoder();
const natural=n=>Number.isSafeInteger(n)&&n>=0;
class Failure extends Error {}
function check(ok,status="unconfirmed"){
  if(!ok)throw new Failure(status);
}

// Outside maintenance every supported mutation advances a table
// count, a ready bit, the revision or edits. A completed registration alone
// does not change edits. Checking just that counter would splice two scans.
const versionSQL=`SELECT revision,edits,
    (SELECT first_day FROM snapshot_cleanup_v6) AS floor,
    (SELECT count(*) FROM snapshot_retired) AS removed,
    (SELECT count(*) FROM snapshot_official) AS official,
    (SELECT count(*) FROM snapshot_evidence) AS evidence,
    (SELECT count(*) FROM snapshot_evidence_days) AS days,
    (SELECT count(*) FROM snapshot_evidence_days WHERE damaged=1) AS damaged,
    (SELECT count(*) FROM snapshot_attempts) AS attempts,
    (SELECT count(*) FROM snapshot_attempts WHERE ready=1) AS ready,
    (SELECT count(*) FROM snapshot_blocks) AS blocks
  FROM snapshot_active_revision`;

// Aggregate each side before joining. Multiple references never multiply
// the manifest or its blocks. No payload, locator, attempt or scope is
// included in the result of this query. Inspect only public header fields.
const inventorySQL=`WITH
  days AS (
    SELECT d.scope,d.archive_day,count(e.seq) AS actual,
      (d.damaged OR d.last_seq<>count(e.seq) OR d.last_seq<>max(e.seq)) AS broken
    FROM snapshot_evidence_days d LEFT JOIN snapshot_evidence e
      ON e.scope=d.scope AND e.archive_day=d.archive_day
    GROUP BY d.scope,d.archive_day
  ),
  refs AS (
    SELECT attempt,envelope,scope,archive_day,revision,1 AS official,
      length(reference) AS bytes,0 AS broken FROM snapshot_official
    UNION ALL
    SELECT e.attempt,e.envelope,e.scope,e.archive_day,e.revision,0,
      length(e.reference),coalesce(d.broken,1)
    FROM snapshot_evidence e LEFT JOIN days d ON d.scope=e.scope AND d.archive_day=e.archive_day
  ),
  links AS (
    SELECT attempt,min(archive_day) AS day,min(scope) AS scope,min(envelope) AS envelope,
      sum(official) AS official,count(*)-sum(official) AS evidence,sum(bytes) AS locatorBytes,
      (max(broken) OR min(archive_day)<>max(archive_day) OR min(scope)<>max(scope)
        OR min(revision)<>max(revision) OR min(envelope)<>max(envelope)) AS broken
    FROM refs GROUP BY attempt
  ),
  pieces AS (
    SELECT attempt,count(*) AS blocks,sum(length(payload)) AS bytes,max(part) AS last,
      min(envelope) AS envelope,min(envelope)<>max(envelope) AS broken
    FROM snapshot_blocks GROUP BY attempt
  ),
  names AS (
    SELECT attempt FROM snapshot_attempts UNION SELECT attempt FROM links UNION SELECT attempt FROM pieces
  ),
  inventory AS (
    SELECT coalesce(a.archive_day,l.day) AS day,coalesce(l.scope,'') AS bucket,n.attempt AS id,
      coalesce(l.official,0) AS official,coalesce(l.evidence,0) AS evidence,
      coalesce(l.locatorBytes,0) AS locatorBytes,a.parts,a.ready,
      coalesce(p.blocks,0) AS blocks,coalesce(length(a.manifest),0)+coalesce(p.bytes,0) AS packageBytes,
      (coalesce(l.broken,0) OR coalesce(p.broken,0)
        OR (a.attempt IS NOT NULL AND (
          (l.attempt IS NOT NULL AND (a.envelope<>l.envelope OR a.archive_day<>l.day))
          OR (p.attempt IS NOT NULL AND (p.last>=a.parts OR p.envelope<>a.envelope))
          OR hex(substr(a.manifest,1,2))<>'0102'
          OR hex(substr(a.manifest,19,4))<>printf('%08X',a.parts)
          OR hex(substr(a.manifest,31,4))<>printf('%08X',a.parts)))) AS broken
    FROM names n LEFT JOIN snapshot_attempts a ON a.attempt=n.attempt
      LEFT JOIN links l ON l.attempt=n.attempt LEFT JOIN pieces p ON p.attempt=n.attempt
    UNION ALL
    SELECT archive_day,scope,'',0,0,0,NULL,NULL,0,0,1 FROM days WHERE actual=0
  )
  SELECT day,official,evidence,locatorBytes,parts,ready,blocks,packageBytes,broken
  FROM inventory ORDER BY day,bucket,id LIMIT ? OFFSET ?`;

async function query(db,sql,...args){
  const result=await db.prepare(sql).bind(...args).all();
  check(result?.success===true&&Array.isArray(result.results));
  return result.results;
}

async function version(db,keys){
  const rows=await query(db,versionSQL);
  check(rows.length===1&&rows[0].revision===keys.revision,"account_changed");
  const {edits,official,evidence,days,damaged,attempts,ready,blocks}=rows[0];
  const state=[rows[0].removed,edits,official,evidence,days,damaged,attempts,ready,blocks];
  check(state.every(natural));
  const {floor}=rows[0];
  check(floor===null||calendarDay(floor));
  return {stamp:state.join(".")+"."+(floor??""),floor};
}

function describe(row,window){
  const {day,parts,ready,blocks,official,evidence,packageBytes,locatorBytes,broken}=row;
  check([blocks,official,evidence,packageBytes,locatorBytes].every(natural)&&[0,1].includes(broken));
  const present=parts!==null;
  check(present?natural(parts)&&parts>0&&[0,1].includes(ready):ready===null);
  const date=calendarDay(day)?day:null;
  const retention=date?age(date,window):"unknown";
  let state;
  if(present)state=ready?"ready_unverified":blocks===parts?"unconfirmed":"partial";
  else if(!blocks&&!official&&!evidence)state="index_gap";
  else state=blocks||official||broken?"orphan":"pending";
  const orphan=state==="orphan"||state==="index_gap";
  const damaged=!!broken||!date||orphan||!!(ready&&blocks!==parts)||!!(official&&!ready);
  const unregistered=present&&!evidence;
  // A metadata scan cannot authenticate ciphertext or prove quiescence.
  const review=retention!=="retained"||damaged||unregistered||state!=="ready_unverified";
  return {date,retention,state,official,evidence,packages:Number(present),blocks,packageBytes,locatorBytes,
    unregistered,orphan,damaged,review};
}

function summarize(items){
  const totals={};
  for(const age of ["expired","retained","future","unknown"]){
    const counts={official:0,evidence:0,packages:0,blocks:0,packageBytes:0,locatorBytes:0,
      pending:0,partial:0,unconfirmed:0,ready_unverified:0,index_gap:0,
      unregistered:0,orphan:0,damaged:0,review:0};
    for(const row of items)if(row.retention===age){
      for(const name of Object.keys(counts)){
        counts[name]+=Number(row[name]??(row.state===name));
        check(natural(counts[name]));
      }
    }
    totals[age]=counts;
  }
  return totals;
}

// The signed offset belongs to one immutable inventory version. It contains
// no sort keys. A rejected page invalidates every subtotal from that scan.
export async function previewSnapshotRetention(db,authority,request={}){
  let initialized=false;
  try{
    const {limit=20,cursor}=request;
    check(natural(limit)&&limit>=1&&limit<=100,"invalid");
    const {clock=Date.now,account}=authority;
    check(typeof clock==="function"&&typeof account==="function","invalid");
    function current(){
      let instant;
      try{instant=clock();}catch{throw new Failure("unconfirmed");}
      const range=retentionWindow(instant);
      check(range,"invalid");
      return range;
    }
    const window=current(),base=snapshotContext({...authority,date:window.today});
    function guard(){
      let active;
      try{active=account();}catch{}
      check(active===base.scope.account,"account_changed");
      check(current().today===window.today,"restart_required");
    }
    guard();
    const keys=await snapshotIndexKeys(base,true);
    initialized=true;
    const {stamp:before,floor}=await version(db,keys);
    if(floor>window.first)window.first=floor;
    const message=position=>encoder.encode(JSON.stringify(["retention-preview-v1",keys.revision,
      keys.scopeId,window.today,before,limit,position]));
    let offset=0;
    if(cursor!=null){
      check(typeof cursor==="string"&&/^[1-9]\d{0,15}\.[0-9a-f]{64}$/.test(cursor),"invalid");
      const [number,hex]=cursor.split(".");
      offset=Number(number);
      check(natural(offset)&&natural(offset+limit),"invalid");
      const tag=Uint8Array.from(hex.match(/../g),s=>parseInt(s,16));
      check(await crypto.subtle.verify("HMAC",keys.tokenKey,tag,message(offset)),"restart_required");
    }
    guard();
    const rows=await query(db,inventorySQL,limit+1,offset);
    check(rows.length<=limit+1);
    const items=rows.slice(0,limit).map(row=>describe(row,window));
    const totals=summarize(items);
    let nextCursor=null;
    if(rows.length>limit){
      const position=offset+limit;
      const tag=await crypto.subtle.sign("HMAC",keys.tokenKey,message(position));
      nextCursor=position+"."+Array.from(new Uint8Array(tag),n=>n.toString(16).padStart(2,"0")).join("");
    }
    check((await version(db,keys)).stamp===before,"restart_required");
    guard();
    return {status:"ok",...window,items,totals,nextCursor};
  }catch(error){
    return {status:error instanceof Failure?error.message:initialized?"unconfirmed":"invalid"};
  }
}
