import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {isDeepStrictEqual} from "node:util";
import {at,expected} from "./helpers/snapshot-fixture.mjs";
import {binding} from "./helpers/snapshot-db.mjs";
import {archiveRows,seedFourth,verifyUpgrade} from "./helpers/snapshot-upgrade.mjs";
import {readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {listEvidence,stageEvidence} from "../src/snapshot-evidence.mjs";

test("every interrupted 0005 prefix blocks indexed access and resumes without rewriting 0004 data",async()=>{
  const files=readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort();
  const ddl=files.map(f=>readFileSync("migrations/"+f,"utf8"));
  assert.equal(files[4],"0005_staging_guards.sql");
  const sql=new DatabaseSync(":memory:"),db=binding(sql);
  try{
    sql.function("date",(src,offset)=>src==="now"&&offset==="+8 hours"?expected.date:null);
    sql.exec(ddl.slice(0,4).join(""));
    const old=await seedFourth(db,at),{day,entries}=old;
    const before=await archiveRows(db),pending=entries.find(e=>e.kind==="pending");
    const pieces=ddl[4].split(/(?=^CREATE )/m);
    assert.equal(pieces.length,4);
    for(const statement of pieces){
      assert.deepEqual(await listEvidence(db,day),{status:"unconfirmed"});
      assert.deepEqual(await stageEvidence(db,pending.pack,pending.ref),{status:"unconfirmed"});
      assert(isDeepStrictEqual((await readOfficialSnapshot(db,day)).run,entries[0].run));
      assert(isDeepStrictEqual(await archiveRows(db),before));
      sql.exec(statement);
    }
    sql.exec(ddl[4]);
    sql.exec(readFileSync("schema.sql","utf8"));
    assert(isDeepStrictEqual(await archiveRows(db),before));
    await verifyUpgrade(db,old);
    const after=await archiveRows(db);
    assert(isDeepStrictEqual(after.slice(0,4),before.slice(0,4)));
    assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{sql.close();}
});
