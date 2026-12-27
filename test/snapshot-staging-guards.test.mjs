import test from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {expected,sample} from "./helpers/snapshot-fixture.mjs";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {listEvidence,readEvidence,recoverEvidence,stageEvidence} from "../src/snapshot-evidence.mjs";

const key="X7Ab".repeat(16),a=expected.scope.account;
const day={...expected,key,account:()=>a,clock:()=>expected.reportAt};
const options=()=>({...day,attemptId:crypto.randomUUID(),rowBudget:1024});
const reserve="INSERT INTO snapshot_attempts",block="INSERT INTO snapshot_blocks";
const ready="UPDATE snapshot_attempts SET ready",payload="AS payload";
const state=db=>db.sql.prepare(`SELECT count(*) attempts,max(ready) ready,
  (SELECT count(*) FROM snapshot_blocks) blocks,(SELECT count(*) FROM snapshot_evidence) registrations,
  (SELECT count(*) FROM snapshot_official) winners FROM snapshot_attempts`).get();
const edits=db=>db.sql.prepare("SELECT edits FROM snapshot_revisions ORDER BY seq DESC LIMIT 1").get().edits;

function inject(db,point,intercept,n=1){
  const client=monitor(db,(sql,execute)=>{
    if(!sql.includes(point)||--n!==0)return execute();
    client.hit=true;
    return intercept(execute);
  });
  return client;
}
async function switchTo(db,previous,next){
  const result=await changeSnapshotRevision(db,{key,previous,next});
  assert.equal(result.status,"ok");
}

async function setup(t,stop,n=1){
  const db=snapshotDb(t,()=>expected.date),peer=db.second(),opts=options(),run=await sample();
  await switchTo(db,null,a);
  const pack=await prepareSnapshot(run,opts);
  assert(pack.blocks.length>2);
  const save=target=>stageEvidence(target,pack,opts);
  const legacy=(target,context=opts)=>stageSnapshot(target,pack,context);
  const ref={...opts,envelopeId:pack.envelopeId};
  let request;
  if(stop){
    const paused=inject(db,stop,()=>{throw Error("synthetic interruption");},n);
    const result=await save(paused);
    assert(paused.hit&&result.reference&&!result.ready);
    request={...day,reference:result.reference};
  }
  return {db,peer,pack,opts,run,save,legacy,ref,request};
}

// Inject through a second connection, beyond the JS preflight. Assertions
// live outside the intercepted query so a swallowed D1 exception cannot pass.
const updates={manifest:"manifest=zeroblob(length(manifest))",date:"archive_day='2036-02-29'",
  count:"parts=parts+1",combined:"ready=1,parts=parts+1,manifest=zeroblob(110)"};
for(const operation of ["stage","read","recover"])for(const [field,edit] of Object.entries(updates)){
  test("a registered "+field+" cannot change during "+operation,async t=>{
    const {db,peer,run,save,request}=await setup(t,operation==="stage"?null:ready);
    let denied;
    const client=inject(db,operation==="read"?payload:ready,execute=>{
      try{peer.sql.exec("UPDATE snapshot_attempts SET "+edit+" WHERE ready=0");}
      catch(e){denied=e;}
      return execute();
    });
    const result=operation==="stage"?await save(client):operation==="read"?
      await readEvidence(client,request):await recoverEvidence(client,request);
    assert(client.hit);
    assert.match(denied?.message??"",/Immutable snapshot metadata/);
    assert.equal(result.status,"ok");
    assert.equal(result.ready,operation!=="read");
    assert.equal(state(peer).ready,Number(operation!=="read"));
    assert.equal(result.candidate,true);
    assert(isDeepStrictEqual(result.run,run));
    if(operation==="read")assert.equal(client.stats.writes,0);
    assert.equal(state(peer).winners,0);
    assert.equal(edits(peer),0);
  });
}

test("pending identity and version are immutable before any block or foreign key can protect them",async t=>{
  const {db,peer,save}=await setup(t,block);
  for(const change of ["attempt=lower(hex(randomblob(32)))","envelope=lower(hex(randomblob(32)))",
    "version=2","ready=1,archive_day='2036-02-29'"]){
    assert.throws(()=>peer.sql.exec("UPDATE snapshot_attempts SET "+change),/Immutable snapshot metadata/);
  }
  assert.equal(state(peer).blocks,0);
  assert.equal(state(peer).ready,0);
  assert.equal((await save(db)).ready,true);
  assert.equal(edits(db),0);
});

for(const [name,point,n] of [["pending",reserve,1],["partial",block,2],["unconfirmed",ready,1]]){
  test("retired "+name+" cannot progress through a stale legacy session even after switching back",async t=>{
    const {db,peer,legacy,save,request,ref}=await setup(t,point,n);
    const before=state(peer);
    await switchTo(peer,a,"B2");
    for(const current of ["B2","A3"]){
      if(current==="A3")await switchTo(peer,"B2","A3");
      const response=await legacy(db);
      assert.deepEqual(response,{status:"write_failed"});
      assert.deepEqual(state(peer),before);
      assert.deepEqual(await save(db),{status:"account_changed"});
      assert.deepEqual(await recoverEvidence(db,request),{status:"account_changed"});
      assert.deepEqual(await readEvidence(db,request),{status:"account_changed"});
      assert.deepEqual(await publishSnapshot(db,ref),{status:"account_changed"});
      const ctx={...day,scope:{...day.scope,account:current},account:()=>current};
      assert.deepEqual(await readOfficialSnapshot(db,ctx),{status:"missing"});
      assert.deepEqual(await listEvidence(db,ctx),{status:"ok",coverage:"unknown",upper:0,items:[],nextCursor:null});
      assert.deepEqual(state(peer),before);
    }
  });

  for(const live of [false,true]){
    test("switch at legacy "+name+" SQL execution with "+(live?"live":"stale")+" callback",async t=>{
      const {db,peer,opts,legacy}=await setup(t,point,n);
      let current=a,atSwitch;
      const client=inject(db,point,async execute=>{
        await switchTo(peer,a,"B2");
        current="B2";
        atSwitch=state(peer);
        return execute();
      },n);
      const result=await legacy(client,{...opts,account:()=>live?current:a});
      assert(client.hit&&atSwitch);
      assert.deepEqual(state(peer),atSwitch);
      assert.deepEqual(result,{status:live?"account_changed":"write_failed"});
    });
  }

  test("lost legacy "+name+" acknowledgement resumes only under the active revision",async t=>{
    const {db,peer,save,legacy,request,run,pack}=await setup(t,reserve);
    const client=inject(db,point,async execute=>{await execute();throw Error("lost reply");},n);
    assert.deepEqual(await legacy(client),{status:"write_failed"});
    assert(client.hit);
    const committed=state(peer);
    assert.equal(committed.blocks,point===reserve?0:point===block?n:pack.blocks.length);
    assert.equal(committed.ready,Number(point===ready));
    const result=await save(peer);
    assert.equal(result.ready,true);
    assert.equal(result.reference,request.reference);
    assert.equal(result.sequence,1);
    assert(isDeepStrictEqual((await legacy(db)).run,run));
    assert.equal(edits(db),0);
    const done=state(db);
    await switchTo(peer,a,"B2");
    assert.deepEqual(await legacy(db),{status:"write_failed"});
    assert.deepEqual(state(peer),done);
  });
}

test("unregistered packages retain the low-level compatibility contract after switching",async t=>{
  const {db,peer,legacy,run,ref}=await setup(t);
  await switchTo(peer,a,"B2");
  assert.equal((await legacy(db)).status,"ok");
  assert(isDeepStrictEqual((await readSnapshot(db,ref)).run,run));
  assert.deepEqual(await publishSnapshot(db,ref),{status:"account_changed"});
  assert.equal(state(peer).registrations,0);
});

test("an already ready replay cannot use the legacy writer or protected delivery after retirement",async t=>{
  const {db,peer,save,legacy,ref,run}=await setup(t);
  const first=await save(db);
  assert.equal(first.ready,true);
  assert.equal((await publishSnapshot(db,ref)).status,"published");
  await switchTo(peer,a,"B2");
  const before=state(db);
  assert.deepEqual(await legacy(db),{status:"write_failed"});
  assert.deepEqual(await readEvidence(db,{...day,reference:first.reference}),{status:"account_changed"});
  assert.deepEqual(await readOfficialSnapshot(db,day),{status:"account_changed"});
  assert.deepEqual(state(db),before);
  // Internal verification still trusts the caller's original reference.
  assert(isDeepStrictEqual((await readSnapshot(db,ref)).run,run));
});

test("a replacing insert cannot exchange a pending manifest or a block under the same primary key",async t=>{
  const {db,peer,save,run}=await setup(t,ready);
  const replacement=peer.sql.prepare(`INSERT OR REPLACE INTO snapshot_attempts
    SELECT attempt,envelope,archive_day,version,parts,zeroblob(110),1,created_ms FROM snapshot_attempts`);
  assert.equal(replacement.run().changes,0);
  assert.equal(peer.sql.prepare(`INSERT OR REPLACE INTO snapshot_blocks
    SELECT attempt,envelope,part,zeroblob(length(payload)) FROM snapshot_blocks WHERE part=0`).run().changes,0);
  assert.equal(state(db).ready,0);
  assert.equal(edits(peer),0);
  const result=await save(db);
  assert.equal(result.ready,true);
  assert(isDeepStrictEqual(result.run,run));
});

test("a missing active revision is never a match even for a retained legacy writer",async t=>{
  const {db,legacy,request}=await setup(t,block,2);
  const before=state(db);
  // Temporarily model an orphan in a disposable database. The inconsistent
  // state is visible only inside this savepoint and is never committed.
  db.sql.exec("SAVEPOINT fault; PRAGMA defer_foreign_keys=ON; DELETE FROM snapshot_revisions");
  try{
    assert.deepEqual(await legacy(db),{status:"write_failed"});
    assert.deepEqual(await recoverEvidence(db,request),{status:"account_changed"});
    assert.deepEqual(state(db),before);
  }finally{db.sql.exec("ROLLBACK TO fault; RELEASE fault");}
  assert.deepEqual(db.sql.prepare("PRAGMA foreign_key_check").all(),[]);
  assert.equal((await legacy(db)).status,"ok");
});

test("a legitimate concurrent confirmation leaves the first winner and all other readers valid",async t=>{
  const {db,peer,save,ref,run}=await setup(t);
  const first=await save(db);
  assert.equal((await publishSnapshot(db,ref)).status,"published");
  const other=await sample(),opts=options(),pack=await prepareSnapshot(other,opts);
  const begin=inject(peer,ready,()=>{throw Error("interrupted");});
  const pending=await stageEvidence(begin,pack,opts);
  assert.equal(pending.ready,false);
  let result;
  const reader=inject(db,payload,async execute=>{
    result=await stageSnapshot(peer,pack,opts);
    return execute();
  });
  const read=await readEvidence(reader,{...day,reference:first.reference});
  assert.equal(result.status,"ok");
  assert(isDeepStrictEqual(read.run,run));
  assert.equal(edits(db),0);
  assert.equal((await recoverEvidence(db,{...day,reference:pending.reference})).ready,true);
  assert.equal((await publishSnapshot(peer,{...opts,envelopeId:pack.envelopeId})).status,"conflict");
  assert(isDeepStrictEqual((await readOfficialSnapshot(db,day)).run,run));
});
