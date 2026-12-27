import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,readdirSync} from "node:fs";
import {prepareLocalCopy} from "../scripts/history-upgrade.mjs";
import {cleanSnapshotTail} from "../src/snapshot-cleanup-local.mjs";
import {fixture,T,D,label} from "./helpers/snapshot-application.mjs";
const read=name=>readFileSync(new URL("../"+name,import.meta.url),"utf8");
const steps=readdirSync(new URL("../migrations",import.meta.url)).sort()
  .filter(n=>n.endsWith(".sql")).map(n=>read("migrations/"+n));
const catalog=db=>db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all();
const count=(db,name)=>db.prepare("SELECT count(*) n FROM "+name).get().n;
const apply=db=>prepareLocalCopy(db,{rehearse:false});

for(const [name,n] of [["empty",0],["vault only",1],["published schema",3],["v6",6]])
  test("Archive upgrade: "+name+" supports rehearsal and repeat install",t=>{
    const db=new DatabaseSync(":memory:");
    t.after(()=>db.close());
    assert.equal(read("schema.sql"),steps.join(""));
    db.exec(steps.slice(0,n).join(""));
    if(n)db.exec("INSERT INTO vault VALUES('demo','synthetic',123)");
    const before=catalog(db);
    assert.equal(prepareLocalCopy(db).status,"rolled_back");
    assert.deepEqual(catalog(db),before);
    const first=apply(db);
    assert.equal(first.status,"prepared");
    const saved=catalog(db);
    assert.equal(apply(db).initial.library,true);
    assert.deepEqual(catalog(db),saved);
    assert.equal(count(db,"snapshot_local_library"),0);
    assert.equal(count(db,"vault"),n?1:0);
    if(n)assert.equal(db.prepare("SELECT value FROM vault WHERE name='demo'").get().value,"synthetic");
    assert.equal(db.prepare("PRAGMA foreign_key_check").get(),undefined);
  });

for(const seq of [-1,0])test("Archive upgrade: isolate an imported sequence of "+seq+" below a valid tip",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(steps.slice(0,3).join(""));
  const insert=db.prepare("INSERT INTO snapshot_revisions(seq,revision) VALUES(?,?)");
  insert.run(seq,"1".repeat(64));
  insert.run(5,"2".repeat(64));
  const before=catalog(db);
  assert.throws(()=>apply(db),/snapshot_revisions.seq.*Isolate/);
  assert.deepEqual(catalog(db),before);
  assert.deepEqual(db.prepare("SELECT seq FROM snapshot_revisions ORDER BY seq").all().map(x=>x.seq),[seq,5]);
});

test("Archive upgrade: a real local publication retains its mapping up to Beijing midnight",async t=>{
  const f=fixture(t),db=f.db.sql,clock=()=>f.state.now;
  const session=await f.start();
  apply(db);
  const rounds=[];
  for(const [at,app] of [[T-D,1],[T,2]]){
    f.set(at);
    f.state.library=[app];
    const r=await session.collect();
    assert.equal(r.status,"published");
    rounds.push(r);
  }
  assert.equal(apply(db).initial.library,true);
  const [first,next]=rounds;
  const {run}=await session.read(first);
  const scope=run.scope;
  const authority={scope,key:"LocalV12".repeat(8),account:()=>f.profile.revision,clock};
  const edge=Date.parse(label(T+29*D)+"T00:00:00+08:00");
  const cleanup=f.db.second().sql;
  const clean=()=>cleanSnapshotTail(cleanup,authority,{date:first.date,sequence:first.sequence});
  f.state.now=edge-1;
  assert.equal((await clean()).status,"retained");
  assert.equal(count(db,"snapshot_local_library"),2);
  f.state.now=edge;
  assert.equal((await clean()).status,"removed");
  assert.equal((await clean()).status,"already_removed");
  assert.equal(count(db,"snapshot_local_library"),1);
  assert.equal(count(db,"snapshot_official"),1);
  assert.equal((await session.read(next)).status,"ok");
  assert.equal(db.prepare("PRAGMA foreign_key_check").get(),undefined);
});

test("Archive upgrade: ordered migrations and the manual schema preserve the same vault",t=>{
  const connections=["ordered","manual"].map(mode=>{
    const db=new DatabaseSync(":memory:");
    t.after(()=>db.close());
    db.exec(steps[0]);
    db.exec("INSERT INTO vault VALUES('demo','fixture',42)");
    for(let i=0;i<2;i++){
      if(mode==="ordered")for(const sql of steps)db.exec(sql);
      else db.exec(read("schema.sql"));
    }
    assert.equal(prepareLocalCopy(db).initial.library,false);
    assert.equal(apply(db).status,"prepared");
    assert.equal(db.prepare("SELECT expires FROM vault WHERE name='demo'").get().expires,42);
    return db;
  });
  assert.deepEqual(catalog(connections[0]),catalog(connections[1]));
});
