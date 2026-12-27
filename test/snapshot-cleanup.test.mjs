import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {expected,sample,at} from "./helpers/snapshot-fixture.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {snapshotHistory} from "../src/snapshot-history.mjs";
import {cleanSnapshotTail} from "../src/snapshot-cleanup-local.mjs";
import {changeSnapshotRevision} from "../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {previewSnapshotRetention} from "../src/snapshot-preview.mjs";

const {scope,date,reportAt}=expected,key="X7Ab".repeat(16);
async function setup(t){
  let days=0;
  const day=()=>new Date(reportAt+days*86400000).toISOString().slice(0,10);
  const db=snapshotDb(t,day),{sql}=db;
  const auth={scope,key,account:()=>scope.account,clock:()=>reportAt+days*86400000};
  const service=snapshotHistory(db,auth);
  assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
  async function add(){
    const options={...auth,date:day(),attemptId:crypto.randomUUID(),reportAt:auth.clock(),rowBudget:1024};
    const pack=await prepareSnapshot(await sample({now:at+days*86400000}),options);
    const ref={...options,envelopeId:pack.envelopeId};
    const saved=await service.stage(pack,ref);
    assert.equal(saved.ready,true);
    return {...ref,reference:saved.reference};
  }
  const first=await add();
  assert.equal((await service.publish(first)).status,"published");
  const clean=(sequence=1,connection=db.second().sql)=>cleanSnapshotTail(connection,auth,{date,sequence});
  return {sql,db,auth,service,first,add,clean,advance:n=>{days=n;}};
}

test("closed days survive rollback, stale pages, old unregistered writers and lost receipts",async t=>{
  const {sql,service,first,add,clean,advance,db,auth}=await setup(t);
  await add();
  const {nextCursor}=await service.list({date,limit:1});
  assert(nextCursor);
  advance(29);
  assert.equal((await clean(2)).status,"retained");
  advance(30);
  const live=await add();
  const results=await Promise.all([clean(2),clean(2)]);
  assert.equal(results.filter(x=>x.status==="removed").length,1);
  assert.equal((await clean(2)).status,"already_removed");
  assert.equal(sql.prepare("SELECT edits FROM snapshot_active_revision").get().edits,0);
  assert.equal((await service.read(live)).status,"ok");
  assert.equal((await service.publish(live)).status,"published");
  advance(0);
  for(const response of [service.read(first),service.recover(first),service.list({date,cursor:nextCursor}),
    service.official({date}),service.publish(first)])assert.equal((await response).status,"expired");
  const opts={...first,attemptId:"anonymous",envelopeId:undefined};
  const pack=await prepareSnapshot(await sample(),opts);
  assert.notEqual((await stageSnapshot(db,pack,opts)).status,"ok");
  assert.notEqual((await service.stage(pack,{date,attemptId:opts.attemptId,envelopeId:pack.envelopeId})).status,"ok");
  assert.throws(()=>sql.exec("UPDATE snapshot_floor SET first_day='2036-02-01'"));
  assert.throws(()=>sql.exec("DELETE FROM snapshot_revisions"));
  advance(30);
  assert.equal((await clean()).status,"removed");
  assert.equal((await clean()).status,"already_removed");
  assert.equal((await service.read(live)).status,"ok");
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(),[]);
  const count=()=>sql.prepare("SELECT total_changes() n").get().n,before=count();
  assert.equal((await previewSnapshotRetention(db,auth)).status,"ok");
  assert.equal(count(),before);
});

test("deletion fault rolls back all reference and block changes, restart resumes",async t=>{
  const {sql,clean,advance}=await setup(t);
  advance(31);
  sql.exec("CREATE TRIGGER interrupt BEFORE DELETE ON snapshot_attempts BEGIN SELECT RAISE(ABORT,'pause'); END");
  assert.equal((await clean()).status,"review");
  for(const name of ["blocks","attempts","official","evidence","floor"])
    assert(sql.prepare("SELECT 1 FROM snapshot_"+name).get());
  assert(!sql.prepare("SELECT 1 FROM snapshot_retired").get());
  sql.exec("DROP TRIGGER interrupt");
  assert.equal((await clean()).status,"removed");
});

test("unknown scope, malformed day, switched revision, damaged bytes and foreign official links fail closed",async t=>{
  const {sql,db,auth,advance,clean}=await setup(t);
  advance(30);
  const target={date,sequence:1};
  assert.equal((await cleanSnapshotTail(sql,auth,{...target,date:"2036-02-31"})).status,"invalid");
  assert.notEqual((await cleanSnapshotTail(sql,{...auth,scope:{...scope,account:"other"}},target)).status,"removed");
  sql.exec("UPDATE snapshot_official SET archive_day='2036-03-31'");
  assert.equal((await clean()).status,"review");
  assert(sql.prepare("SELECT 1 FROM snapshot_official").get());
  assert.equal((await changeSnapshotRevision(db,{key,previous:scope.account,next:"new"})).status,"ok");
  assert.equal((await clean()).status,"account_changed");
  assert.notEqual((await changeSnapshotRevision(db,{key,previous:"new",next:scope.account})).status,"ok");
  const other=await setup(t);
  other.sql.exec("UPDATE snapshot_blocks SET payload=zeroblob(length(payload))");
  other.advance(31);
  assert.equal((await other.clean()).status,"review");
  assert(other.sql.prepare("SELECT 1 FROM snapshot_blocks").get());
});

test("every interrupted 0006 prefix converges to the fresh schema",()=>{
  const ddl=readFileSync("migrations/0006_retention.sql","utf8");
  const full=readFileSync("schema.sql","utf8");
  assert(full.endsWith(ddl));
  const pieces=ddl.split(/(?=^CREATE )/m);
  const catalog=db=>db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
  const fresh=new DatabaseSync(":memory:");
  fresh.exec(full);
  for(let i=0;i<pieces.length;i++){
    const sql=new DatabaseSync(":memory:");
    sql.exec(full.slice(0,-ddl.length)+pieces.slice(0,i).join(""));
    assert.throws(()=>sql.prepare("SELECT * FROM snapshot_cleanup_v6"));
    sql.exec(i%2?full:ddl);
    assert.deepEqual(catalog(sql),catalog(fresh));
    sql.close();
  }
  fresh.close();
});

test("a committed but unacknowledged tail never consumes the next sequence",async t=>{
  const {db,advance,add,clean,sql}=await setup(t);
  await add();
  advance(30);
  const local=db.second().sql;
  let commits=0;
  const faulty={
    prepare:text=>local.prepare(text),
    exec(text){
      local.exec(text);
      if(text==="COMMIT"&&++commits===2)throw Error("lost");
    },
    get isTransaction(){return local.isTransaction;}
  };
  assert.equal((await clean(2,faulty)).status,"review");
  assert.equal(commits,2);
  assert.equal((await clean(2)).status,"already_removed");
  assert.equal(sql.prepare("SELECT last_seq FROM snapshot_evidence_days").get().last_seq,1);
  assert(sql.prepare("SELECT 1 FROM snapshot_official").get());
  assert.equal((await clean()).status,"removed");
});

test("closed partial attempts cannot resume, while new days can stage and publish",async t=>{
  const {db,sql,service,first,advance,clean,add,auth}=await setup(t);
  sql.exec("UPDATE snapshot_attempts SET ready=0");
  const edits=sql.prepare("SELECT edits FROM snapshot_active_revision").get().edits;
  advance(30);
  assert.equal((await clean()).status,"review");
  for(const statement of [
    "UPDATE snapshot_attempts SET ready=1",
    "UPDATE snapshot_blocks SET payload=payload",
    "UPDATE snapshot_evidence SET reference=reference",
    "UPDATE snapshot_official SET reference=reference",
    "UPDATE snapshot_evidence_days SET last_seq=2",
    "INSERT OR REPLACE INTO snapshot_blocks SELECT * FROM snapshot_blocks"
  ])assert.throws(()=>sql.exec(statement),/Closed snapshot/);
  assert.equal(sql.prepare("SELECT edits FROM snapshot_active_revision").get().edits,edits);
  const live=await add();
  assert.equal((await service.publish(live)).status,"published");
  advance(0);
  assert.equal((await service.recover(first)).status,"expired");
  assert.equal((await previewSnapshotRetention(db,auth)).totals.expired.packages,1);
});

test("changing the active revision during the delivery query returns no data",async t=>{
  const {db,auth,first}=await setup(t);
  let count=0;
  const wrapped={prepare(text){
    if(text.includes("snapshot_cleanup_v6")&&++count===2)
      db.sql.prepare("INSERT INTO snapshot_revisions(revision) VALUES(?)").run("e".repeat(64));
    return db.prepare(text);
  }};
  assert.deepEqual(await snapshotHistory(wrapped,auth).read(first),{status:"account_changed"});
  assert.equal(count,2);
});

test("an unrelated live read can straddle cleanup without a false edits conflict",async t=>{
  const {db,auth,advance,add,clean,sql}=await setup(t);
  advance(30);
  const live=await add();
  let removed;
  const wrapped={prepare(text){
    const query=db.prepare(text);
    return {bind(...args){
      const statement=query.bind(...args);
      return {async all(){
        const reply=await statement.all();
        if(!removed&&text.includes("FROM snapshot_blocks"))removed=await clean();
        return reply;
      }};
    }};
  }};
  const page=await previewSnapshotRetention(db,auth,{limit:1});
  assert(page.nextCursor);
  const response=await snapshotHistory(wrapped,auth).read(live);
  assert.equal(removed?.status,"removed");
  assert.equal(response.status,"ok");
  assert.equal((await previewSnapshotRetention(db,auth,{limit:1,cursor:page.nextCursor})).status,"restart_required");
  assert.equal(sql.prepare("SELECT edits FROM snapshot_active_revision").get().edits,0);
});
