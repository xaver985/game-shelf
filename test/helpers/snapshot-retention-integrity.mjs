// The same SQL and application-level checks run on SQLite and local D1.
// The synthetic ledger has a pre-cutover gap and two existing receipts.
import assert from "node:assert/strict";
import {changeSnapshotRevision} from "../../src/snapshot-publication.mjs";
import {monitor} from "./snapshot-monitor.mjs";

const key="Y7cd".repeat(16);
const rotate=(db,previous,next)=>changeSnapshotRevision(db,{key,previous,next});
const run=(db,sql)=>db.prepare(sql).bind().run();
const rows=async(db,sql)=>(await db.prepare(sql).bind().all()).results;
const token=c=>"'"+c.repeat(64)+"'";

export async function verifyLedger(db,recursive){
  await run(db,"PRAGMA recursive_triggers="+recursive);
  assert.equal((await rows(db,"PRAGMA recursive_triggers"))[0].recursive_triggers,recursive);
  assert.deepEqual(await rotate(db,null,"A"),{status:"ok"});
  assert.deepEqual(await rotate(db,"A","B"),{status:"ok"});
  await run(db,"UPDATE snapshot_revisions SET seq=7 WHERE seq=2");
  await run(db,"INSERT INTO snapshot_floor VALUES(1,'2036-03-02')");
  await run(db,"UPDATE snapshot_revisions SET edits=19 WHERE seq=7");
  for(const [part,c] of [[1,"a"],[2,"b"]]){
    await run(db,`INSERT INTO snapshot_retired
      SELECT ${token(c)},${token("d")},'2036-03-01',${part},revision FROM snapshot_revisions WHERE seq=1`);
  }
  async function state(){
    return [
      await rows(db,"SELECT * FROM snapshot_revisions ORDER BY seq"),
      await rows(db,"SELECT * FROM snapshot_retired ORDER BY seq")
    ];
  }
  const saved=await state();
  assert.deepEqual(saved[0].map(r=>[r.seq,r.edits]),[[1,0],[7,19]]);
  assert.equal(saved[1].length,2);
  const blocked=sql=>assert.rejects(async()=>run(db,sql),/Closed snapshot/,sql);
  for(const column of ["seq","rowid","oid","_rowid_"]){
    await blocked(`UPDATE snapshot_revisions SET ${column}=8 WHERE seq=1`);
    await blocked(`UPDATE OR REPLACE snapshot_revisions SET ${column}=7 WHERE seq=1`);
    await blocked(`INSERT OR REPLACE INTO snapshot_revisions(${column},revision) VALUES(7,${token("f")})`);
  }
  await blocked("UPDATE snapshot_revisions SET revision="+token("e")+" WHERE seq=1");
  await blocked("INSERT OR REPLACE INTO snapshot_revisions(revision) SELECT revision FROM snapshot_revisions WHERE seq=1");
  await blocked("INSERT INTO snapshot_revisions(seq,revision) VALUES(5,"+token("e")+")");
  await blocked("DELETE FROM snapshot_revisions WHERE seq=7");

  // Attempt alone, (scope, day, seq) alone, then both on different rows.
  for(const [id,seq] of [["attempt",3],[token("c"),1],["attempt",2]]){
    await blocked(`INSERT OR REPLACE INTO snapshot_retired
      SELECT ${id},scope,archive_day,${seq},revision FROM snapshot_retired WHERE seq=1`);
  }
  await blocked("UPDATE OR REPLACE snapshot_retired SET seq=2 WHERE seq=1");
  await blocked("DELETE FROM snapshot_retired");
  assert.deepEqual(await state(),saved);

  for(const [previous,next,status] of [
    ["B","A","conflict"],["B","B","conflict"],["A","B","already_active"],
    [null,"B","account_changed"],["A","C","account_changed"]
  ])assert.deepEqual(await rotate(db,previous,next),{status});
  assert.deepEqual(await state(),saved);

  let writes=0;
  const lost=monitor(db,async(sql,send)=>{
    const reply=await send();
    if(sql.startsWith("INSERT INTO snapshot_revisions")){
      assert.equal(reply.meta.changes,1);
      writes++;
      throw Error("lost acknowledgement");
    }
    return reply;
  });
  assert.deepEqual(await rotate(lost,"B","C"),{status:"unconfirmed"});
  assert.equal(writes,1);
  assert.deepEqual(await rotate(db,"B","C"),{status:"already_active"});
  assert.deepEqual(await rotate(db,"C","A"),{status:"conflict"});
  assert.deepEqual(await rotate(db,"A","B"),{status:"account_changed"});
  const [ledger,receipts]=await state();
  assert.deepEqual(ledger.map(r=>r.seq),[1,7,8]);
  assert.deepEqual(ledger.slice(0,2),saved[0]);
  assert.deepEqual(receipts,saved[1]);
  assert.deepEqual(await rows(db,"PRAGMA foreign_key_check"),[]);
}
