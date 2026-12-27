// Trusted local SQLite only. Supply an exclusive DatabaseSync connection
// (never share that connection across awaits). No Worker or request route.
import {snapshotContext,readSnapshot} from "./snapshot-store.mjs";
import {snapshotIndexKeys,recoverLocator} from "./snapshot-publication.mjs";
import {calendarDay,retentionWindow} from "./snapshot-retention.mjs";

class Stop extends Error {}
function check(value,status="review"){
  if(!value)throw new Stop(status);
}

function reader(sql){
  return {prepare(text){
    const query=sql.prepare(text);
    return {bind(...args){
      return {all:()=>({success:true,results:query.all(...args)})};
    }};
  }};
}

// One closed scope/day, one descending sequence number per call. A retry
// cannot consume the next item, even after a lost COMMIT acknowledgement.
export async function cleanSnapshotTail(sql,authority,{date,sequence}={}){
  let transaction=false;
  try{
    check(calendarDay(date)&&Number.isSafeInteger(sequence)&&sequence>0,"invalid");
    const base=snapshotContext({...authority,date}),{account,scope}=base;
    const {clock=Date.now}=authority;
    const keys=await snapshotIndexKeys(base,true);
    const {scopeId,revision}=keys;
    const get=(text,...args)=>sql.prepare(text).get(...args);
    function change(n,text,...args){
      check(sql.prepare(text).run(...args).changes===n);
    }
    function begin(){
      sql.exec("BEGIN IMMEDIATE");
      transaction=true;
    }
    function commit(){
      sql.exec("COMMIT");
      transaction=false;
    }
    function authorize(){
      const window=retentionWindow(clock());
      check(window&&window.today===get("SELECT date('now','+8 hours') today").today,"clock_changed");
      check(date<window.first,"retained");
      const active=get("SELECT revision,edits FROM snapshot_active_revision");
      check(account()===scope.account&&active?.revision===revision,"account_changed");
      check(Number.isSafeInteger(active.edits));
      return {...window,edits:active.edits};
    }

    // A crash here can only close expired dates. Existing v1 installations
    // remain in compatibility mode until the coordinated cutover.
    begin();
    const {first}=authorize();
    const floor=get("SELECT first_day FROM snapshot_cleanup_v6");
    if(!floor)change(1,"INSERT INTO snapshot_floor VALUES(1,?)",first);
    else if(first>floor.first_day)change(1,"UPDATE snapshot_floor SET first_day=?",first);
    commit();

    begin();
    const {edits,today}=authorize();
    check(get("SELECT first_day FROM snapshot_cleanup_v6")?.first_day>date);
    const id=[scopeId,date];
    if(get("SELECT 1 FROM snapshot_retired WHERE scope=? AND archive_day=? AND seq=? AND revision=?",
      ...id,sequence,revision)){
      commit();
      return {status:"already_removed"};
    }
    const day=get("SELECT * FROM snapshot_evidence_days WHERE scope=? AND archive_day=?",...id);
    check(day?.damaged===0&&day.last_seq===sequence);
    const stats=get(`SELECT count(*) n,max(seq) tail FROM snapshot_evidence
      WHERE scope=? AND archive_day=?`,...id);
    check(stats.n===sequence&&stats.tail===sequence);
    const row=get("SELECT * FROM snapshot_evidence WHERE scope=? AND archive_day=? AND seq=?",...id,sequence);
    check(row?.revision===revision&&row.version===1);
    const {attempt,envelope}=row;
    const staged=get("SELECT * FROM snapshot_attempts WHERE attempt=?",attempt);
    check(staged?.ready===1&&staged.archive_day===date&&staged.envelope===envelope);
    const attemptId=await recoverLocator({...base,...keys},row,sequence);
    const links=sql.prepare("SELECT * FROM snapshot_official WHERE attempt=? LIMIT 2").all(attempt);
    check(links.length<=1);
    if(links.length){
      const [o]=links;
      check(o.scope===scopeId&&o.archive_day===date&&o.revision===revision&&o.envelope===envelope&&o.version===1);
      check(await recoverLocator({...base,...await snapshotIndexKeys(base)},o)===attemptId);
    }
    const restored=await readSnapshot(reader(sql),{...base,attemptId,envelopeId:envelope,reportAt:clock()});
    check(restored.status==="ok");
    check(authorize().today===today,"clock_changed");

    change(1,"INSERT INTO snapshot_retired VALUES(?,?,?,?,?)",attempt,...id,sequence,revision);
    change(links.length,"DELETE FROM snapshot_official WHERE attempt=?",attempt);
    change(1,"DELETE FROM snapshot_evidence WHERE attempt=?",attempt);
    // 0004 marked the day damaged. Only the authenticated, dense tail
    // transition is repaired, inside this same writer transaction.
    if(sequence===1)change(1,"DELETE FROM snapshot_evidence_days WHERE scope=? AND archive_day=?",...id);
    else change(1,`UPDATE snapshot_evidence_days SET damaged=0,last_seq=last_seq-1
      WHERE scope=? AND archive_day=? AND damaged=1 AND last_seq=?`,...id,sequence);
    change(staged.parts,"DELETE FROM snapshot_blocks WHERE attempt=?",attempt);
    change(1,"DELETE FROM snapshot_attempts WHERE attempt=?",attempt);
    // No concurrent writer can contribute to this delta. Never reset
    // preexisting edits or compensate an unexpected trigger count.
    change(1,"UPDATE snapshot_revisions SET edits=? WHERE revision=? AND edits=?",
      edits,revision,edits+staged.parts+1);
    check(authorize().today===today,"clock_changed");
    commit();
    return {status:"removed",blocks:staged.parts};
  }catch(error){
    if(transaction&&sql.isTransaction)sql.exec("ROLLBACK");
    return {status:error instanceof Stop?error.message:"review"};
  }
}
