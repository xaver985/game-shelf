import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {binding,snapshotDb} from "./helpers/snapshot-db.mjs";
import {at,expected,sample} from "./helpers/snapshot-fixture.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {seedFourth} from "./helpers/snapshot-upgrade.mjs";
import {changeSnapshotRevision} from "../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {snapshotHistory} from "../src/snapshot-history.mjs";
import {previewSnapshotRetention as preview} from "../src/snapshot-preview.mjs";

const key="X7Ab".repeat(16),{scope,date,reportAt}=expected;
const authority={key,scope,account:()=>scope.account,clock:()=>reportAt};
const expire=Date.parse("2036-03-31T00:00:00+08:00");
const changes=db=>db.prepare("SELECT total_changes() n").get().n;
const inventory="WITH\n  days AS";
const bytes=value=>Buffer.byteLength(JSON.stringify(value));

async function full(t,mode){
  const dir=mkdtempSync(join(tmpdir(),"gs-history-"));
  const file=join(dir,"offline.db");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);
  try{
    db.exec("PRAGMA journal_mode="+mode);
    db.function("date",(source,offset)=>source==="now"&&offset==="+8 hours"?date:null);
    const schema=readFileSync("schema.sql","utf8");
    db.exec(schema.slice(0,schema.indexOf("CREATE TRIGGER IF NOT EXISTS snapshot_registered_reserve")));
    const {entries,day}=await seedFourth(binding(db),at);
    db.exec(schema);
    const opts={...day,attemptId:crypto.randomUUID()};
    const legacy=await prepareSnapshot(entries[0].run,opts);
    assert.equal((await stageSnapshot(binding(db),legacy,opts)).status,"ok");
    // created_ms is deliberately unrelated to archive_day.
    db.exec("UPDATE snapshot_attempts SET created_ms=0 WHERE ready=0 AND parts>0");
    return {file,entries};
  }finally{db.close();}
}

for(const mode of ["DELETE","WAL"]){
  test("read-only "+mode+" preview deduplicates the winner, resumes on reopen and counts physical bytes",async t=>{
    const {file,entries}=await full(t,mode);
    const auth={...authority,clock:()=>expire};
    const open=async options=>{
      const sql=new DatabaseSync(file,{readOnly:true});
      try{
        const client=monitor(binding(sql));
        const result=await preview(client,auth,options);
        assert.equal(result.status,"ok");
        assert.equal(client.stats.writes,0);
        assert.equal(client.stats.reads,3);
        assert.equal(client.stats.maxBlob,0);
        assert.equal(changes(sql),0);
        return result;
      }finally{sql.close();}
    };
    const whole=await open({limit:100});
    assert.equal(whole.today,"2036-03-31");
    assert.equal(whole.first,"2036-03-02");
    assert.equal(whole.items.length,8);
    assert.equal(whole.nextCursor,null);
    assert(whole.items.every(x=>x.review&&x.retention==="expired"&&x.date===date));
    const totals=whole.totals.expired;
    assert.deepEqual([totals.official,totals.evidence,totals.packages,totals.unregistered],[1,7,7,1]);
    assert.deepEqual([totals.pending,totals.partial,totals.unconfirmed,totals.ready_unverified],[1,1,2,4]);
    assert.equal(totals.damaged,1);
    assert.equal(totals.orphan,0);
    const winner=whole.items.find(x=>x.official);
    assert.equal(winner.evidence,1);
    assert.equal(winner.packages,1);
    assert.equal(winner.blocks,entries[0].pack.blocks.length);
    const sql=new DatabaseSync(file,{readOnly:true});
    try{
      const {n,payload}=sql.prepare("SELECT count(*) n,sum(length(payload)) payload FROM snapshot_blocks").get();
      assert.equal(totals.packageBytes,payload+110*7);
      assert.equal(totals.blocks,n);
      const stored=sql.prepare(`SELECT sum(length(reference))+
        (SELECT sum(length(reference)) FROM snapshot_official) AS n FROM snapshot_evidence`).get();
      assert.equal(totals.locatorBytes,stored.n);
      const today=await preview(binding(sql),authority);
      assert.equal(today.totals.retained.official,1);
      assert.equal(today.totals.expired.packages,0);
      assert.equal(today.totals.retained.packages,7);
      assert.equal(today.totals.retained.damaged,1);
      const text=JSON.stringify(whole);
      for(const field of ["account","scope","revision","manifest","payload","envelope","attempt","reference","created_ms"])
        assert(!text.includes(field),field);
      for(const {ref} of entries)assert(!text.includes(ref.attemptId)&&!text.includes(ref.envelopeId));
      assert(!text.includes(scope.account)&&!text.includes(key));
      assert.equal(changes(sql),0);
    }finally{sql.close();}
    for(const limit of [1,2,3,7,8,20]){
      const rows=[];
      let cursor=null;
      do{
        const page=await open({cursor,limit});
        assert.deepEqual(await open({cursor,limit}),page);
        assert(page.items.length<=limit);
        rows.push(...page.items);
        assert(rows.length<=8);
        cursor=page.nextCursor;
      }while(cursor);
      assert.deepEqual(rows,whole.items);
    }
  });
}

async function active(t){
  const db=snapshotDb(t,()=>date),peer=db.second(),svc=snapshotHistory(db,authority);
  assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
  const run=await sample();
  async function write(point,n=1){
    const options={...expected,...authority,attemptId:crypto.randomUUID(),rowBudget:1024};
    const pack=await prepareSnapshot(run,options);
    const ref={date,attemptId:options.attemptId,envelopeId:pack.envelopeId};
    const writer=monitor(db,(q,execute)=>{
      if(point&&q.includes(point)&&--n===0)throw Error("interrupted");
      return execute();
    });
    const result=await snapshotHistory(writer,authority).stage(pack,ref);
    assert(result.reference);
    return {ref,pack,result,request:{date,reference:result.reference}};
  }
  return {db,peer,svc,write};
}

test("empty, invalid and denied preview calls cannot disclose any records",async t=>{
  const db=snapshotDb(t);
  assert.deepEqual(await preview(db,authority),{status:"account_changed"});
  await changeSnapshotRevision(db,{key,previous:null,next:scope.account});
  const empty=await preview(db,authority);
  assert.equal(empty.status,"ok");
  assert.deepEqual(empty.items,[]);
  assert.equal(empty.nextCursor,null);
  for(const limit of [0,101,-1,"2",0.5])assert.deepEqual(await preview(db,authority,{limit}),{status:"invalid"});
  for(const cursor of ["1.bad",42,"0."+"a".repeat(64),"",{}])
    assert.deepEqual(await preview(db,authority,{cursor}),{status:"invalid"});
  assert.deepEqual(await preview(db,{...authority,clock:()=>NaN}),{status:"invalid"});
  assert.deepEqual(await preview(db,{...authority,clock:()=>{throw Error("private");}}),{status:"unconfirmed"});
  assert.deepEqual(await preview(db,{...authority,account:()=>"stale"}),{status:"account_changed"});
  const broken=monitor(db,()=>{throw Error("private SQL detail");});
  assert.deepEqual(await preview(broken,authority),{status:"unconfirmed"});
});

test("a signed preview cannot combine pages after appends, block fills, confirmation, publication or rollover",async t=>{
  const {db,peer,write,svc}=await active(t);
  const first=await write(),pending=await write("INSERT INTO snapshot_attempts");
  const incomplete=await write("INSERT INTO snapshot_blocks",2);
  const whole=await write("SET ready=1");
  const start=async()=>{
    const page=await preview(db,authority,{limit:1});
    assert(page.nextCursor);
    return {cursor:page.nextCursor,limit:1};
  };
  const again=async (query,auth=authority)=>assert.deepEqual(await preview(peer,auth,query),{status:"restart_required"});
  let query=await start();
  await again({...query,limit:2});
  await again({...query,cursor:query.cursor.replace(/^1/,"2")});
  await again(query,{...authority,clock:()=>reportAt+86400000});
  assert.equal((await svc.recover(whole.request)).ready,true);
  await again(query);
  query=await start();
  assert.equal((await svc.publish(first.ref)).status,"published");
  await again(query);
  query=await start();
  assert.equal((await svc.stage(pending.pack,pending.ref)).ready,true);
  await again(query);
  query=await start();
  const partial=monitor(peer,(sql,execute)=>{
    if(sql.includes("SET ready=1"))throw Error("interrupted");
    return execute();
  });
  assert.equal((await snapshotHistory(partial,authority).stage(incomplete.pack,incomplete.ref)).ready,false);
  await again(query);
  query=await start();
  await write();
  await again(query);
  query=await start();
  peer.sql.exec("UPDATE snapshot_blocks SET payload=payload WHERE part=0");
  await again(query);
  query=await start();
  await changeSnapshotRevision(db,{key,previous:scope.account,next:"B2"});
  assert.deepEqual(await preview(peer,authority,query),{status:"account_changed"});
  const current={...authority,scope:{...scope,account:"B2"},account:()=>"B2"};
  await again(query,current);
});

test("real metadata changes across a preview query require a restart with no partial page",async t=>{
  const {db,peer,write}=await active(t);
  const waiting=await write("SET ready=1");
  for(const mode of ["confirm","day","live","switch"]){
    let hit=false,ms=reportAt,account=scope.account;
    const reader=monitor(db,async(q,send)=>{
      const result=await send();
      if(q.includes(inventory)){
        hit=true;
        if(mode==="confirm")assert.equal((await snapshotHistory(peer,authority).recover(waiting.request)).ready,true);
        if(mode==="day")ms+=86400000;
        if(mode==="live")account="B2";
        if(mode==="switch")await changeSnapshotRevision(peer,{key,previous:scope.account,next:"B2"});
      }
      return result;
    });
    const result=await preview(reader,{...authority,account:()=>account,clock:()=>ms});
    assert(hit);
    assert.equal(reader.stats.writes,0);
    assert.deepEqual(result,{status:mode==="switch"||mode==="live"?"account_changed":"restart_required"});
  }
});

test("a broken day index and orphaned blocks remain visible for review without guessing a date",async t=>{
  const {db,write}=await active(t);
  const {pack}=await write();
  const {sql}=db;
  sql.exec("DELETE FROM snapshot_evidence");
  sql.exec("SAVEPOINT orphan; PRAGMA defer_foreign_keys=ON; DELETE FROM snapshot_attempts");
  try{
    const before=changes(sql);
    const report=await preview(db,authority);
    assert.equal(report.status,"ok");
    assert.deepEqual(report.items.map(x=>x.state),["orphan","index_gap"]);
    assert(report.items.every(x=>x.review&&x.orphan&&x.damaged));
    assert.equal(report.totals.unknown.blocks,pack.blocks.length);
    assert.equal(report.totals.unknown.packages,0);
    assert.equal(report.totals.retained.index_gap,1);
    assert.equal(changes(sql),before);
  }finally{sql.exec("ROLLBACK TO orphan; RELEASE orphan");}
});

test("bounded inventory plans and actual result bytes for 1,200 attempts across 60 days",async t=>{
  const {db}=await active(t),{sql}=db;
  const insert=sql.prepare(`INSERT INTO snapshot_attempts VALUES(?,?,?,1,1,?,0,?)`);
  const block=sql.prepare("INSERT INTO snapshot_blocks VALUES(?,?,0,zeroblob(1024))");
  // Synthetic metadata only. The preview must never decrypt this dummy body.
  const manifest=new Uint8Array(110);
  manifest.set([1,2]);manifest[21]=1;manifest[33]=1;
  sql.exec("BEGIN");
  for(let i=0;i<1200;i++){
    const id=i.toString(16).padStart(64,"0");
    const day=new Date(Date.parse(date)-(i%60-1)*86400000).toISOString().slice(0,10);
    insert.run(id,id,day,manifest,0);
    block.run(id,id);
  }
  sql.exec("COMMIT");
  const plans=[],cost={reads:0,rows:0,bytes:0};
  const client={prepare(q){
    const st=db.prepare(q);
    return {bind(...args){
      const bound=st.bind(...args);
      return {async all(){
        const result=await bound.all();
        cost.reads++;
        cost.rows+=result.results.length;
        cost.bytes+=bytes(result.results);
        if(q.includes(inventory)&&!plans.length)
          plans.push(...sql.prepare("EXPLAIN QUERY PLAN "+q).all(...args).map(x=>x.detail));
        return result;
      }};
    }};
  }};
  const before=changes(sql),begin=performance.now();
  let cursor,pages=0,maxBytes=0,prior="",total=0;
  do{
    const page=await preview(client,authority,{limit:100,cursor});
    assert.equal(page.status,"ok");
    assert.equal(page.items.length,100);
    assert(page.items.every(x=>x.unregistered&&x.review&&x.blocks===1&&x.packageBytes===1134));
    for(const item of page.items){
      assert(item.date>=prior);
      prior=item.date;
    }
    pages++;
    total+=page.items.length;
    maxBytes=Math.max(maxBytes,bytes(page));
    cursor=page.nextCursor;
    assert(pages<=12);
  }while(cursor);
  assert.equal(total,1200);
  assert.equal(cost.reads,pages*3);
  assert.equal(cost.rows,1200+11+2*pages);
  assert.equal(changes(sql),before);
  assert(plans.length);
  t.diagnostic("preview metrics "+JSON.stringify({pages,total,maxBytes,...cost,ms:Math.round(performance.now()-begin),plans}));
});

test("a detached reservation is distinct from a never-written round and a missing ready block is damaged",async t=>{
  const {db,write}=await active(t);
  const x=await write();
  const pending=await write("INSERT INTO snapshot_attempts");
  assert.equal(pending.result.status,"pending");
  const detached=await write("INSERT INTO snapshot_blocks");
  db.sql.prepare("DELETE FROM snapshot_blocks WHERE envelope=? AND part=0").run(x.ref.envelopeId);
  const first=await preview(db,authority);
  assert.equal(first.totals.retained.pending,1);
  assert.equal(first.totals.retained.damaged,1);
  db.sql.prepare("DELETE FROM snapshot_attempts WHERE envelope=?").run(detached.ref.envelopeId);
  const second=await preview(db,authority);
  assert.equal(second.totals.retained.evidence,3);
  assert.equal(second.totals.retained.packages,1);
  // The whole day is marked damaged. Neither missing reservation is safe
  // to classify as a new pending attempt any more.
  assert.equal(second.totals.retained.orphan,2);
  assert(second.items.every(x=>x.damaged&&x.review));
});

test("unknown and future dates are review-only, and an unindexed official still counts once",async t=>{
  const {db,svc}=await active(t);
  const opts={...authority,...expected,attemptId:crypto.randomUUID()};
  const pack=await prepareSnapshot(await sample(),opts);
  const ref={...opts,envelopeId:pack.envelopeId};
  assert.equal((await stageSnapshot(db,pack,ref)).status,"ok");
  assert.equal((await svc.publish(ref)).status,"published");
  const extra=db.sql.prepare(`INSERT INTO snapshot_attempts
    SELECT ?,envelope,?,version,parts,manifest,0,0 FROM snapshot_attempts WHERE ready=1`);
  extra.run("3".repeat(64),"2036-02-31");
  extra.run("4".repeat(64),"2036-03-02");
  const report=await preview(db,authority);
  assert.equal(report.status,"ok");
  assert.equal(report.totals.retained.official,1);
  assert.equal(report.totals.retained.evidence,0);
  assert.equal(report.totals.retained.unregistered,1);
  assert.equal(report.totals.unknown.damaged,1);
  assert.equal(report.totals.future.packages,1);
  assert(report.items.every(x=>x.review));
  assert(!JSON.stringify(report).includes("2036-02-31"));
});
