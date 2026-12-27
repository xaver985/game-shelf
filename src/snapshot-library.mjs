// Private, optional complement to the v1 game-level Steam flags. Neither
// the library nor its mapping is wishlist or SKU evidence. Keep app IDs
// only inside the encrypted, attempt-bound local record.
import {snapshotLibraryKey} from "./snapshot-publication.mjs";
import {snapshotBlob} from "./snapshot-store.mjs";
import {referenceFor} from "./snapshot-evidence.mjs";
import {check} from "./values.mjs";

const table="snapshot_local_library",limit=262144;
const encoder=new TextEncoder();
function parameters({scopeId,revision},date,envelope,iv){
  return {name:"AES-GCM",iv,additionalData:encoder.encode(JSON.stringify([1,scopeId,revision,date,envelope]))};
}

// At most 10,000 safe integer app IDs. Store a one-based position in
// the authenticated list, zero for other games and null for unresolved.
// Do not retain other games' catalogue identifiers.
export async function sealLibrary(key,keys,date,envelope,run,library){
  const positions=new Map([...run.list.byGame.keys()].map((id,i)=>[id,i+1]));
  const pairs=library.map(([app,id])=>[app,id===null?null:positions.get(id)??0]);
  const bytes=encoder.encode(JSON.stringify(pairs));
  const payload=new Uint8Array(bytes.length+28);
  check(payload.length<=limit);
  const iv=crypto.getRandomValues(payload.subarray(0,12));
  const cipher=await crypto.subtle.encrypt(parameters(keys,date,envelope,iv),
    await snapshotLibraryKey(key,keys.scopeId),bytes);
  payload.set(new Uint8Array(cipher),12);
  return payload;
}

// Use identical optional DDL for the offline upgrade rehearsal and writer.
// Older readers never create these objects. Deletion also follows the attempt
// on local bindings where enforcement of foreign keys is disabled.
export const librarySchema=Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${table} (
    attempt TEXT NOT NULL PRIMARY KEY, envelope TEXT NOT NULL,
    payload BLOB NOT NULL CHECK(typeof(payload)='blob' AND length(payload) BETWEEN 29 AND ${limit}),
    FOREIGN KEY(attempt,envelope) REFERENCES snapshot_attempts(attempt,envelope) ON DELETE CASCADE
  ) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS snapshot_local_library_expire AFTER DELETE ON snapshot_attempts
    BEGIN DELETE FROM ${table} WHERE attempt=OLD.attempt; END`,
]);

export async function storeLibrary(db,{scopeId,revision},day,seq,envelope,payload){
  async function write(sql,...args){
    const out=await db.prepare(sql).bind(...args).run();
    check(out?.success);
    return out.meta.changes;
  }
  for(const statement of librarySchema)await write(statement);
  const select=`FROM snapshot_evidence e JOIN snapshot_active_revision r ON r.revision=e.revision
    WHERE e.scope=? AND e.archive_day=? AND e.seq=? AND e.revision=? AND e.envelope=?`;
  const args=[scopeId,day,seq,revision,envelope];
  if(!await write(`INSERT INTO ${table} (attempt,envelope,payload)
    SELECT e.attempt,e.envelope,? ${select} ON CONFLICT(attempt) DO NOTHING`,payload.buffer,...args)){
    // Replaying a sealed scheduled ticket may only confirm the same bytes.
    const existing=await db.prepare(`SELECT 1 ${select} AND EXISTS (
      SELECT 1 FROM ${table} l WHERE l.attempt=e.attempt AND l.envelope=e.envelope AND l.payload=?)`)
      .bind(...args,payload.buffer).all();
    check(existing?.success&&existing.results?.length===1);
  }
}

function index(run,pairs){
  const ids=[...run.list.byGame.keys()],apps=new Set(),byGame=new Map();
  const {mapping}=run.diagnostics;
  check(Array.isArray(pairs)&&pairs.length===mapping.library.requested);
  let mapped=0,prior=0;
  for(const pair of pairs){
    check(Array.isArray(pair)&&pair.length===2);
    const [app,n]=pair;
    check(Number.isSafeInteger(app)&&app>prior);
    prior=app;
    apps.add(app);
    if(n===null)continue;
    check(Number.isInteger(n)&&n>=0&&n<=ids.length);
    mapped++;
    if(!n)continue;
    const id=ids[n-1];
    if(!byGame.has(id))byGame.set(id,new Set());
    byGame.get(id).add(app);
  }
  check(mapped===mapping.library.mapped&&new Set([...apps,...run.list.appIds]).size===mapping.uniqueApps);
  for(const id of ids)check(byGame.has(id)===(run.ownership.evidence.get(id).inSteam===true));
  return {apps,byGame};
}

// Read within the archive's two-head fence. A v1-only database, a missing
// trace or an uncertain binding cannot supply proof of an app transition.
// Keep this optional budget separate from the v1 report and price limits.
export async function readLibraries(db,key,keys,days,now){
  const traces=new Map();
  if(!days.some(day=>day.rounds.some(({run,candidate})=>candidate&&
    [...run.ownership.evidence.values()].some(e=>e.inSteam))))return traces;
  try{
    const installed=await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .bind(table).all();
    if(!installed?.success||installed.results?.length!==1)return traces;
  }catch{return traces;}
  const secret=await snapshotLibraryKey(key,keys.scopeId);
  let budget=6*1024*1024;
  for(const {date,rounds} of days)for(const {run,reference,sequence,candidate} of rounds){
    if(!candidate||!run.diagnostics.sources.library.records)continue;
    now();
    try{
      const data=await db.prepare(`SELECT e.seq,e.attempt,e.envelope,length(l.payload) AS size,l.payload
        FROM snapshot_evidence e JOIN ${table} l ON l.attempt=e.attempt AND l.envelope=e.envelope
        JOIN snapshot_active_revision r ON r.revision=e.revision
        WHERE e.scope=? AND e.archive_day=? AND e.seq=? AND e.revision=? AND length(l.payload)<=?`)
        .bind(keys.scopeId,date,sequence,keys.revision,Math.min(budget,limit)).all();
      check(data?.success&&data.results.length===1);
      const row=data.results[0],bytes=snapshotBlob(row.payload,row.size);
      budget-=bytes.length;
      check(await referenceFor({...keys,date},row)===reference);
      const plain=await crypto.subtle.decrypt(parameters(keys,date,row.envelope,bytes.subarray(0,12)),
        secret,bytes.subarray(12));
      traces.set(run.ownership,index(run,JSON.parse(new TextDecoder().decode(plain))));
    }catch{
      // Legacy (or unreadable) evidence is unknown, never an empty library.
    }
  }
  return traces;
}
