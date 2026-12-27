import test from "node:test";
import assert from "node:assert/strict";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {verifyLedger} from "./helpers/snapshot-retention-integrity.mjs";
import {changeSnapshotRevision} from "../src/snapshot-publication.mjs";

for(const recursive of [0,1]){
  test("SQLite protects revision order and both receipt keys with recursive_triggers="+recursive,async t=>{
    await verifyLedger(snapshotDb(t),recursive);
  });
}

test("an unrelated constraint failure after cutover remains unconfirmed",async t=>{
  const db=snapshotDb(t);
  const change=(previous,next)=>changeSnapshotRevision(db,{key:"Y7cd".repeat(16),previous,next});
  assert.deepEqual(await change(null,"A"),{status:"ok"});
  db.sql.exec(`INSERT INTO snapshot_floor VALUES(1,'2036-03-02');
    CREATE TRIGGER reject_new BEFORE INSERT ON snapshot_revisions
      BEGIN SELECT RAISE(ABORT,'write blocked'); END;`);
  assert.deepEqual(await change("A","B"),{status:"unconfirmed"});
  assert.equal(db.sql.prepare("SELECT count(*) n FROM snapshot_revisions").get().n,1);
  db.sql.exec("DROP TRIGGER reject_new");
  assert.deepEqual(await change("A","B"),{status:"ok"});
  assert.deepEqual(await change("B","A"),{status:"conflict"});
});
