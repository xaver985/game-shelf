// D1 counterpart to the single-tail transition in snapshot-cleanup-local.
// Close the date first. Authenticate outside the writer, then compare the
// complete selection again IN the single SQL statement that retires it.
// This view stores no command or payload. It has no MCP or HTTP entry point.
import {snapshotBlob,readSnapshot} from "./snapshot-store.mjs";
import {snapshotIndexKeys,recoverLocator} from "./snapshot-publication.mjs";
import {calendarDay,retentionWindow} from "./snapshot-retention.mjs";
import {librarySchema} from "./snapshot-library.mjs";

const columns="scope,day,seq,revision,attempt,envelope,parts,edits,today,first_day,evidence,official";
const exact=n=>`SELECT RAISE(ABORT,'Retention conflict') WHERE changes()<>${n};`;
const view="snapshot_local_tail_v1";
export const tailSchema=Object.freeze([
  `CREATE VIEW IF NOT EXISTS ${view} (${columns})
    AS SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0`,
  `CREATE TRIGGER IF NOT EXISTS snapshot_local_retire_v1 INSTEAD OF INSERT ON ${view}
   BEGIN
    INSERT INTO snapshot_retired(attempt,scope,archive_day,seq,revision)
    SELECT e.attempt,e.scope,e.archive_day,e.seq,e.revision
    FROM snapshot_evidence e
    JOIN snapshot_evidence_days d USING(scope,archive_day)
    JOIN snapshot_active_revision r ON r.revision=e.revision
    JOIN snapshot_attempts a ON a.attempt=e.attempt AND a.envelope=e.envelope
    JOIN snapshot_cleanup_v6 f ON f.today=NEW.today AND f.first_day=NEW.first_day
    WHERE e.scope=NEW.scope AND e.archive_day=NEW.day AND e.seq=NEW.seq
      AND e.revision=NEW.revision AND r.edits=NEW.edits AND e.version=1
      AND e.attempt=NEW.attempt AND e.envelope=NEW.envelope AND e.reference=NEW.evidence
      AND a.archive_day=NEW.day AND a.version=1 AND a.ready=1 AND a.parts=NEW.parts
      AND d.last_seq=NEW.seq AND d.damaged=0 AND NEW.day<f.first_day
      AND julianday(f.today)-julianday(f.first_day)=29
      AND (SELECT count(*) FROM snapshot_evidence
        WHERE scope=NEW.scope AND archive_day=NEW.day)=NEW.seq
      AND (SELECT max(seq) FROM snapshot_evidence
        WHERE scope=NEW.scope AND archive_day=NEW.day)=NEW.seq
      AND (SELECT count(*) FROM snapshot_official WHERE attempt=NEW.attempt)=(NEW.official IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM snapshot_local_library
        WHERE attempt=NEW.attempt AND envelope<>NEW.envelope)
      AND NOT EXISTS(SELECT 1 FROM snapshot_local_jobs
        WHERE scope=NEW.scope AND archive_day=NEW.day AND phase IN ('running','sealed'));
    ${exact(1)}
    DELETE FROM snapshot_official WHERE attempt=NEW.attempt AND scope=NEW.scope
      AND archive_day=NEW.day AND revision=NEW.revision AND version=1
      AND envelope=NEW.envelope AND reference=NEW.official;
    ${exact("(NEW.official IS NOT NULL)")}
    DELETE FROM snapshot_evidence WHERE attempt=NEW.attempt;
    ${exact(1)}
    DELETE FROM snapshot_evidence_days WHERE scope=NEW.scope AND archive_day=NEW.day
      AND damaged=1 AND last_seq=1 AND NEW.seq=1;
    ${exact("(NEW.seq=1)")}
    UPDATE snapshot_evidence_days SET damaged=0,last_seq=last_seq-1
      WHERE scope=NEW.scope AND archive_day=NEW.day AND damaged=1 AND last_seq=NEW.seq AND NEW.seq>1;
    ${exact("(NEW.seq>1)")}
    DELETE FROM snapshot_blocks WHERE attempt=NEW.attempt AND envelope=NEW.envelope;
    ${exact("NEW.parts")}
    DELETE FROM snapshot_attempts WHERE attempt=NEW.attempt;
    ${exact(1)}
    SELECT RAISE(ABORT,'Retention conflict') WHERE EXISTS
      (SELECT 1 FROM snapshot_local_library WHERE attempt=NEW.attempt);
    DELETE FROM snapshot_local_review WHERE scope=NEW.scope AND archive_day=NEW.day;
    -- Compensate only the exact 0003 trigger increments of this statement.
    UPDATE snapshot_revisions SET edits=NEW.edits
      WHERE revision=NEW.revision AND edits=NEW.edits+NEW.parts+1;
    ${exact(1)}
   END`
]);

function check(value){
  if(!value)throw Error("Retention requires review");
}
async function one(db,text,...args){
  const out=await db.prepare(text).bind(...args).all();
  check(out?.success&&out.results?.length<=1);
  return out.results[0];
}
async function write(db,text,...args){
  check((await db.prepare(text).bind(...args).run())?.success);
}

// Evidence may include short, partial or failed attempts. Never select by
// age alone. Old unregistered or detached official references need review.
async function oldest(db,keys,window){
  const {scopeId,revision}=keys;
  const row=await one(db,`SELECT date('now','+8 hours') today,
    (SELECT min(archive_day) FROM snapshot_evidence_days WHERE scope=? AND archive_day<?) pending,
    (SELECT min(archive_day) FROM snapshot_official WHERE scope=? AND archive_day<?) official,
    (SELECT first_day FROM snapshot_cleanup_v6) floor
    FROM snapshot_active_revision WHERE revision=?`,scopeId,window.first,scopeId,window.first,revision);
  check(row?.today===window.today&&(!row.floor||row.floor<=window.first));
  check(!row.official||row.pending&&row.official>=row.pending);
  check(row.pending===null||calendarDay(row.pending)&&row.pending<window.first);
  return row.pending;
}

export async function retentionStatus(db,keys,clock){
  try{
    const date=await oldest(db,keys,retentionWindow(clock()));
    if(!date)return {status:"clear"};
    const failed=await one(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_local_review'");
    if(failed&&await one(db,"SELECT 1 FROM snapshot_local_review WHERE scope=? AND archive_day=?",keys.scopeId,date))
      return {status:"review"};
    return {status:"pending"};
  }catch{return {status:"unconfirmed"};}
}

async function close(db,{revision},{first,today}){
  const guard=`date('now','+8 hours')=? AND (SELECT revision FROM snapshot_active_revision)=?`;
  await write(db,`INSERT INTO snapshot_floor SELECT 1,? WHERE ${guard}
    AND NOT EXISTS (SELECT 1 FROM snapshot_floor)`,first,today,revision);
  await write(db,`UPDATE snapshot_floor SET first_day=? WHERE ${guard} AND first_day<?`,first,today,revision,first);
}

const marker=`CREATE TABLE IF NOT EXISTS snapshot_local_review (
  scope TEXT PRIMARY KEY, archive_day TEXT NOT NULL
) WITHOUT ROWID`;
export const maintenanceSchema=Object.freeze([marker,...tailSchema]);

async function retire(db,authority,keys,window,date,deadline){
  const {scopeId,revision}=keys;
  const row=await one(db,`SELECT i.*,a.parts,r.edits FROM snapshot_inventory i
    JOIN snapshot_evidence_days d USING(scope,archive_day)
    JOIN snapshot_attempts a ON a.attempt=i.attempt
    JOIN snapshot_active_revision r ON r.revision=i.revision
    JOIN snapshot_cleanup_v6 f ON f.today=? AND f.first_day=?
    WHERE i.scope=? AND i.archive_day=? AND i.revision=? AND d.damaged=0 AND i.seq=d.last_seq`,
    window.today,window.first,scopeId,date,revision);
  check(row?.version===1&&row.ready===1&&row.staged_day===date&&row.envelope===row.staged_envelope
    &&Number.isSafeInteger(row.seq)&&row.seq>0&&Number.isSafeInteger(row.edits));
  const {attempt,envelope,parts,edits,seq}=row;
  const ctx={...authority,date};
  row.reference=snapshotBlob(row.reference,row.size);
  const attemptId=await recoverLocator({...ctx,...keys},row,seq);
  const link=await one(db,"SELECT *,length(reference) size FROM snapshot_official WHERE attempt=? LIMIT 2",attempt);
  if(link){
    check(link.scope===scopeId&&link.archive_day===date&&link.revision===revision&&
      link.envelope===envelope&&link.version===1);
    link.reference=snapshotBlob(link.reference,link.size);
    check(await recoverLocator({...ctx,...await snapshotIndexKeys(ctx)},link)===attemptId);
  }
  const restored=await readSnapshot(db,{...ctx,attemptId,envelopeId:envelope,reportAt:authority.clock()});
  check(restored.status==="ok"&&authority.account()===authority.scope.account);
  const at=authority.clock();
  check(at<deadline&&retentionWindow(at)?.today===window.today);
  await write(db,`INSERT INTO ${view} (${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    scopeId,date,seq,revision,attempt,envelope,parts,edits,window.today,window.first,
    row.reference.buffer,link?.reference.buffer??null);
  // INSTEAD OF triggers do not contribute to the outer changes() count.
  check(await one(db,`SELECT 1 FROM snapshot_retired WHERE scope=? AND archive_day=? AND seq=?
    AND attempt=? AND revision=?`,scopeId,date,seq,attempt,revision));
}

// At most one ordinary day's three attempts plus one backlog item.
// Every committed tail is a durable checkpoint, even on lost acknowledgement.
export async function maintainHistory(db,authority,window,deadline){
  const {clock}=authority;
  let removed=0,keys,date;
  try{
    keys=await snapshotIndexKeys(authority,true);
    date=await oldest(db,keys,window);
    if(!date)return {status:"clear",removed};
    if(clock()>=deadline)return {status:"pending",removed};
    await close(db,keys,window);
    for(const sql of [...librarySchema,...maintenanceSchema])await write(db,sql);
    while(date&&removed<4&&clock()<deadline){
      await retire(db,authority,keys,window,date,deadline);
      removed++;
      date=await oldest(db,keys,window);
    }
    return {status:date?"pending":"clear",removed};
  }catch{
    // Never roll back publication, re-fetch sources or guess at unknown rows.
    if(date)try{
      await write(db,`INSERT INTO snapshot_local_review SELECT ?,? WHERE
        (SELECT revision FROM snapshot_active_revision)=? AND EXISTS
        (SELECT 1 FROM snapshot_evidence_days WHERE scope=? AND archive_day=?)
        ON CONFLICT(scope) DO UPDATE SET archive_day=excluded.archive_day`,
        keys.scopeId,date,keys.revision,keys.scopeId,date);
    }catch{}
    return {status:"review",removed};
  }
}
