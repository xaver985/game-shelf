// Local SQLite only. The CLI accepts an existing disposable copy and never
// commits changes. No Wrangler, account discovery or network access.
import {DatabaseSync} from "node:sqlite";
import {readFileSync,statSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {maintenanceSchema} from "../src/snapshot-cleanup-worker.mjs";
import {jobSchema} from "../src/snapshot-job-local.mjs";
import {librarySchema} from "../src/snapshot-library.mjs";

const schema=readFileSync(new URL("../schema.sql",import.meta.url),"utf8");
const ledger="snapshot_revisions";
const seqProblem="Invalid snapshot_revisions.seq. Stop migration. Isolate the copy for review. Never renumber or delete records.";
const stop="Stop migration. Isolate the copy for schema and data review.";

function objects(db){
  return new Map(db.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL")
    .all().map(({name,sql})=>[name,sql]));
}
function preflight(db){
  // The v1.4 vault has no snapshot tables. Check every revision, even if
  // the active tip is positive. Keep IDs and encrypted content out of logs.
  const catalog=objects(db),has=catalog.has(ledger);
  if(has&&db.prepare("SELECT 1 FROM snapshot_revisions WHERE typeof(seq)<>'integer' OR seq<=0 LIMIT 1").get())
    throw Error(seqProblem);
  if(!has&&["snapshot_official","snapshot_evidence","snapshot_floor","snapshot_retired","snapshot_local_library","snapshot_local_jobs","snapshot_local_packets","snapshot_local_tail_v1","snapshot_local_review"]
    .some(name=>catalog.has(name)))throw Error(stop);
  if(db.prepare("PRAGMA foreign_key_check").get())throw Error(stop);
  return {ledger:has,library:catalog.has("snapshot_local_library")};
}

function install(db){
  db.exec(schema);
  for(const statement of [...librarySchema,...jobSchema,...maintenanceSchema])db.exec(statement);
}

// Call only on a dedicated connection to a synthetic local copy. Used by
// offline fixtures to test reopen, compatibility and retention after commit.
export function prepareLocalCopy(db,{rehearse=true}={}){
  db.exec("BEGIN IMMEDIATE");
  try{
    const initial=preflight(db);
    install(db);
    const fresh=new DatabaseSync(":memory:");
    try{
      install(fresh);
      const actual=objects(db);
      // CREATE IF NOT EXISTS cannot fix an older incompatible definition.
      for(const [name,sql] of objects(fresh))if(actual.get(name)!==sql)throw Error(stop);
    }finally{fresh.close();}
    const result=preflight(db);
    if(!result.ledger||!result.library)throw Error(stop);
    db.exec(rehearse?"ROLLBACK":"COMMIT");
    return {status:rehearse?"rolled_back":"prepared",initial};
  }catch(error){
    db.exec("ROLLBACK");
    throw error;
  }
}

function main([mode,file,...extra]){
  if(!["--check","--rehearse"].includes(mode)||!file||extra.length||!statSync(file).isFile())
    throw Error("Expected --check or --rehearse and one existing local SQLite copy.");
  const check=mode==="--check";
  const db=new DatabaseSync(file,{readOnly:check});
  try{
    if(check){
      db.exec("BEGIN");
      try{return {status:"checked",...preflight(db)};}
      finally{db.exec("ROLLBACK");}
    }
    return prepareLocalCopy(db);
  }finally{db.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(main(process.argv.slice(2))));}
  catch(error){
    console.error(error.message===seqProblem?seqProblem:stop+" Supply an existing local SQLite copy.");
    process.exitCode=1;
  }
}
