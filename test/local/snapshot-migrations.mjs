// Run separately with Node 24 and the project's installed Wrangler. Never
// execute a deployment script or inherit CLI credentials from the caller.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {isDeepStrictEqual} from "node:util";
import {Miniflare} from "miniflare";
import {deploy} from "../../scripts/deploy.mjs";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../../src/snapshot-publication.mjs";
import {listEvidence,stageEvidence} from "../../src/snapshot-evidence.mjs";
import {seedFourth,archiveRows,verifyUpgrade} from "../helpers/snapshot-upgrade.mjs";
import {expected,sample} from "../helpers/snapshot-fixture.mjs";

const root=fileURLToPath(new URL("../../",import.meta.url));
const read=file=>readFileSync(join(root,file),"utf8");
const bin=join(root,"node_modules/.bin/wrangler");
const database_id="00000000-0000-4000-8000-000000000000",database_name="migration-test";
const files=readdirSync(join(root,"migrations")).filter(f=>f.endsWith(".sql")).sort();
assert.deepEqual(files.slice(0,5),["0001_vault.sql","0002_snapshot.sql","0003_publication.sql",
  "0004_evidence.sql","0005_staging_guards.sql"]);
assert.equal(read("schema.sql"),files.map(f=>read("migrations/"+f)).join(""));
const ledger="SELECT name FROM d1_migrations ORDER BY id";
const entries=files.map(name=>({name}));

function configs(dir){
  // Exercise the DB sections used in verify-clean.sh with synthetic targets.
  for(const file of ["wrangler.toml","wrangler.access.example.toml"]){
    const sections=read(file).split("[[d1_databases]]");
    assert.equal(sections.length,2);
    const db=sections[1];
    assert.match(db,/^\s*binding = "DB"\s+database_name = "[^"]+"\s+database_id = "[^"]+"\s*$/);
    writeFileSync(join(dir,file),'name = "migration-test"\ncompatibility_date = "2025-10-01"\n[[d1_databases]]'+
      db.replace(/database_name = ".*"/,`database_name = "${database_name}"`)
        .replace(/database_id = ".*"/,`database_id = "${database_id}"`));
  }
  // Capture deploy()'s dry configuration only. The injected callback
  // never spawns its CLI arguments and never reads an environment file.
  let config;
  deploy({WORKER_NAME:"migration-test",HOSTNAME_FQDN:"games.example.test",ACCESS_AUD:"a".repeat(64),
    ACCESS_TEAM_DOMAIN:"test.cloudflareaccess.com",D1_NAME:database_name,D1_ID:database_id},(cmd,args)=>{
    if(cmd==="write")config=JSON.parse(args[1]);
    else if(cmd==="wrangler")assert.deepEqual(args.slice(0,2),["deploy","--dry-run"]);
    else assert.equal(cmd,"remove");
  },true);
  assert.deepEqual(config.d1_databases,[{binding:"DB",database_name,database_id}]);
  writeFileSync(join(dir,"generated.json"),JSON.stringify(config));
}

function local(dir){
  const env={HOME:dir,TMPDIR:dir,PATH:dirname(process.execPath),CI:"true",npm_config_offline:"true",
    WRANGLER_HIDE_BANNER:"true",WRANGLER_SEND_METRICS:"false",WRANGLER_SEND_ERROR_REPORTS:"false",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:"false",CLOUDFLARE_CF_FETCH_ENABLED:"false"};
  // Wrangler 4 also consults the npm update cache on unexpected errors.
  mkdirSync(join(dir,"update-check"));
  writeFileSync(join(dir,"update-check/wrangler-latest.json"),JSON.stringify({
    latest:JSON.parse(read("node_modules/wrangler/package.json")).version,lastUpdate:Date.now()
  }));
  function d1(config,...args){
    const result=spawnSync(process.execPath,[bin,"d1",...args,"--local","--config",config,
      "--persist-to",join(dir,"state")],{cwd:dir,env,encoding:"utf8",timeout:60000});
    assert.ifError(result.error);
    assert.equal(result.status,0,"Local D1 "+args[0]+" failed for "+config);
    return result.stdout;
  }
  return {
    migrate:()=>d1("wrangler.toml","migrations","apply","DB"),
    schema:(config="generated.json",file="schema.sql")=>d1(config,"execute","DB","--file",file),
    query:sql=>JSON.parse(d1("generated.json","execute","DB","--json","--command",sql)).map(r=>r.results)
  };
}

function setup(t,through){
  const dir=mkdtempSync(join(tmpdir(),"gs-migrate-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  configs(dir);
  mkdirSync(join(dir,"migrations"));
  const copy=file=>copyFileSync(join(root,file),join(dir,file));
  for(const name of files.slice(0,through))copy("migrations/"+name);
  function upgrade(){
    for(const name of files.slice(through))copy("migrations/"+name);
    copy("schema.sql");
  }
  return {...local(dir),dir,upgrade};
}

const vault="SELECT name,value,expires FROM vault ORDER BY name";
const attempt="a".repeat(64),envelope="b".repeat(64);
// Duplicate primary keys and invalid CHECK values must not add rows.
const insert=`
  INSERT OR IGNORE INTO snapshot_revisions(revision) VALUES('invalid');
  INSERT INTO snapshot_attempts(attempt,envelope,archive_day,version,parts,manifest,ready,created_ms)
    VALUES('${attempt}','${envelope}','2036-03-01',1,1,zeroblob(110),0,12345);
  INSERT OR IGNORE INTO snapshot_attempts(attempt,envelope,archive_day,version,parts,manifest,ready,created_ms)
    VALUES('${attempt}','${attempt}','2036-03-01',1,1,zeroblob(110),0,12345),
          ('${envelope}','${attempt}','2036-03-01',1,1,zeroblob(109),0,12345);
  INSERT INTO snapshot_blocks(attempt,envelope,part,payload) VALUES('${attempt}','${envelope}',0,zeroblob(63));
  INSERT OR IGNORE INTO snapshot_blocks(attempt,envelope,part,payload)
    VALUES('${attempt}','${envelope}',0,zeroblob(64)),('${attempt}','${envelope}',-1,zeroblob(63)),
          ('${attempt}','${envelope}',1,zeroblob(62));`;
const inspect=[
  vault,
  "SELECT count(*) AS attempts,(SELECT count(*) FROM snapshot_blocks) AS blocks FROM snapshot_attempts",
  "SELECT type,name,sql FROM sqlite_master WHERE tbl_name='vault' OR tbl_name GLOB 'snapshot_*' ORDER BY type,name",
  "PRAGMA index_list(snapshot_attempts)",
  "PRAGMA index_list(snapshot_blocks)",
  "PRAGMA foreign_key_list(snapshot_blocks)",
  "PRAGMA index_list(snapshot_revisions)",
  "PRAGMA index_list(snapshot_official)",
  "PRAGMA table_info(snapshot_official)",
  "PRAGMA foreign_key_list(snapshot_official)",
  "SELECT count(*) AS revisions,(SELECT count(*) FROM snapshot_official) AS official FROM snapshot_revisions",
  "PRAGMA index_list(snapshot_evidence)",
  "PRAGMA table_info(snapshot_evidence)",
  "PRAGMA foreign_key_list(snapshot_evidence)",
  "PRAGMA table_info(snapshot_evidence_days)",
  "PRAGMA foreign_key_check"
];
const inspectSQL=inspect.join(";")+";";

let reference;
for(const seeded of [false,true])for(const managed of [true,false]){
  const path=managed?"migrations":"schema.sql";
  test((seeded?"vault upgrade":"empty DB")+" via "+path+", repeat and cross over",t=>{
    const {migrate,schema,query,upgrade}=setup(t,1);
    let before=[];
    if(seeded){
      if(managed)migrate();
      else schema("generated.json","migrations/"+files[0]);
      before=query("INSERT INTO vault VALUES('fixture','opaque',12345);"+vault).at(-1);
      assert.equal(before.length,1);
    }
    upgrade();
    if(managed)migrate();
    else schema();
    const [saved,counts,...catalog]=query(insert+inspectSQL).slice(-inspect.length);
    assert(isDeepStrictEqual(saved,before),"vault changed on installation");
    assert.deepEqual(counts,[{attempts:1,blocks:1}]);
    const [objects,attemptIndexes,blockIndexes,foreignKeys,revisions,official,columns,links,control,
      indexes,evidence,revisionsFK,heads,violations]=catalog;
    assert.deepEqual(objects.filter(o=>o.type==="table").map(o=>o.name),
      ["snapshot_attempts","snapshot_blocks","snapshot_evidence","snapshot_evidence_days",
        "snapshot_floor","snapshot_official","snapshot_retired","snapshot_revisions","vault"]);
    const guards=[...read("schema.sql").matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)/g)].map(m=>m[1]).sort();
    assert(guards.length>0);
    assert.deepEqual(objects.filter(o=>o.type==="trigger").map(o=>o.name),guards);
    assert(attemptIndexes.some(i=>i.origin==="u")&&blockIndexes.some(i=>i.origin==="pk"));
    assert.equal(foreignKeys.length,2);
    assert(revisions.some(i=>i.origin==="u")&&official.some(i=>i.origin==="pk"));
    assert.deepEqual(columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name),["scope","archive_day"]);
    const pair=links.filter(f=>f.table==="snapshot_attempts").sort((a,b)=>a.seq-b.seq);
    assert.deepEqual(pair.map(f=>[f.from,f.to]),[["attempt","attempt"],["envelope","envelope"]]);
    assert.equal(pair[0].id,pair[1].id);
    assert(links.some(f=>f.table==="snapshot_revisions"&&f.from==="revision"&&f.to==="revision"));
    assert.deepEqual(control,[{revisions:0,official:0}]);
    const pk=rows=>rows.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
    assert.deepEqual(pk(evidence),["scope","archive_day","seq"]);
    assert.deepEqual(pk(heads),["scope","archive_day"]);
    assert(indexes.some(i=>i.origin==="pk")&&indexes.some(i=>i.origin==="u"&&i.unique));
    assert.deepEqual(revisionsFK.map(f=>[f.table,f.from,f.to]),[["snapshot_revisions","revision","revision"]]);
    assert.deepEqual(violations,[]);
    assert.deepEqual(objects.filter(o=>o.type==="view").map(o=>o.name),["snapshot_active_revision","snapshot_boundary","snapshot_cleanup_v6","snapshot_inventory"]);
    reference??=catalog;
    assert.deepEqual(catalog,reference);
    if(managed){
      migrate();
      schema();
    }else{
      schema("wrangler.access.example.toml");
      migrate();
    }
    const [after,...rest]=query(inspectSQL+ledger);
    assert(isDeepStrictEqual(after,before),"vault changed on repeat or crossover");
    assert.deepEqual(rest,[counts,...catalog,entries]);
  });
}

// Reopen the exact database used by Wrangler. Close the binding before
// every CLI migration so no client can carry an in-memory schema across it.
async function connected(dir,visit){
  const runtime=new Miniflare({cf:false,modules:true,script:"export default {}",
    d1Persist:join(dir,"state","v3","d1"),d1Databases:{DB:database_id}});
  try{return await visit(await runtime.getD1Database("DB"));}
  finally{await runtime.dispose();}
}

const {scope,date,reportAt}=expected,key="T4x9".repeat(16),account=()=>scope.account;
const daily={scope,date,key,account,clock:()=>reportAt};
async function seed(db,partial,today){
  const run=await sample(today?{now:today.reportAt,wishes:[2],waitlist:[]}:partial?{wishes:[1],waitlist:[]}:{}),options={...expected,...today,key,account,
    attemptId:crypto.randomUUID(),rowBudget:1024};
  const pack=await prepareSnapshot(run,options);
  assert(pack.blocks.length>1);
  let writes=0;
  const interrupted={prepare(sql){
    if(/INSERT INTO snapshot_blocks/i.test(sql)&&++writes===2)throw Error("test interruption");
    return db.prepare(sql);
  }};
  const result=await stageSnapshot(partial?interrupted:db,pack,options);
  assert.equal(result.status,partial?"write_failed":"ok");
  if(partial)assert.equal(writes,2);
  return {run,context:{...options,envelopeId:pack.envelopeId},retry:partial?pack:null};
}

async function verify(db,{run,context}){
  const result=await readSnapshot(db,context);
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,true);
  assert(isDeepStrictEqual(result.run,run));
}

for(const managed of [true,false]){
  const path=managed?"migrations":"schema.sql";
  test("0002 packages survive "+path+" and resume without becoming official",async t=>{
    const {dir,migrate,schema,upgrade}=setup(t,2);
    migrate();
    const [complete,partial]=await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries.slice(0,2));
      return [await seed(db,false),await seed(db,true)];
    });
    upgrade();
    if(managed)migrate();
    else schema();
    await connected(dir,async db=>{
      assert.equal((await readOfficialSnapshot(db,daily)).status,"account_changed");
      assert.equal((await db.prepare("SELECT count(*) n FROM snapshot_revisions").first()).n,0);
      await verify(db,complete);
      const {retry,context}=partial;
      assert.equal((await readSnapshot(db,context)).status,"incomplete");
      const first=await db.prepare(`SELECT count(*) n,sum(part=0 AND payload=?) intact
        FROM snapshot_blocks WHERE envelope=?`).bind(retry.blocks[0].buffer,retry.envelopeId).first();
      assert.deepEqual(first,{n:1,intact:1});
      assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
      assert.equal((await readOfficialSnapshot(db,daily)).status,"missing");
      assert.equal((await stageSnapshot(db,retry,context)).status,"ok");
      await verify(db,partial);
      assert.equal((await readOfficialSnapshot(db,daily)).status,"missing");
    });
    // Repeat and cross over after activation and completion of the half package.
    if(managed){migrate();schema();}
    else{schema("wrangler.access.example.toml");migrate();}
    await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries);
      assert.deepEqual((await db.prepare("SELECT edits FROM snapshot_revisions").all()).results,[{edits:0}]);
      assert.equal((await db.prepare("SELECT count(*) n FROM snapshot_official").first()).n,0);
      assert.equal((await readOfficialSnapshot(db,daily)).status,"missing");
      await verify(db,complete);
      await verify(db,partial);
    });
  });
}

for(const managed of [true,false]){
  test("0003 daily winner, other evidence and partial blocks survive interrupted 0004 via "+
    (managed?"migrations":"schema.sql"),async t=>{
    const {dir,migrate,schema,upgrade}=setup(t,3);
    migrate();
    const snapshot=async db=>Promise.all(["revisions","official","attempts","blocks"].map(async name=>
      (await db.prepare("SELECT * FROM snapshot_"+name+" ORDER BY 1,2,3").all()).results));
    const {winner,other,partial,before,today}=await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries.slice(0,3));
      const now=Date.now();
      const today={date:new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(now),
        reportAt:now,clock:()=>now};
      assert.equal((await db.prepare("SELECT date('now','+8 hours') d").first()).d,today.date);
      assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:account()})).status,"ok");
      const winner=await seed(db,false,today),other=await seed(db,false,today),partial=await seed(db,true,today);
      assert.equal((await publishSnapshot(db,winner.context)).status,"published");
      return {winner,other,partial,before:await snapshot(db),today};
    });
    upgrade();
    const ddl=read("migrations/"+files[3]);
    writeFileSync(join(dir,"partial.sql"),ddl.slice(0,ddl.indexOf("CREATE VIEW")));
    schema("generated.json","partial.sql");
    await connected(dir,async db=>{
      assert.equal((await stageEvidence(db,partial.retry,partial.context)).status,"unconfirmed");
      assert(isDeepStrictEqual(await snapshot(db),before));
      assert(isDeepStrictEqual((await readOfficialSnapshot(db,winner.context)).run,winner.run));
    });
    if(managed){migrate();migrate();schema();}
    else{schema();schema("wrangler.access.example.toml");migrate();}
    await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries);
      assert(isDeepStrictEqual(await snapshot(db),before));
      assert.deepEqual(await listEvidence(db,winner.context),
        {status:"ok",coverage:"unknown",upper:0,items:[],nextCursor:null});
      await verify(db,winner);
      await verify(db,other);
      assert.equal((await readSnapshot(db,partial.context)).status,"incomplete");
      assert.equal((await stageSnapshot(db,partial.retry,partial.context)).status,"ok");
      await verify(db,partial);
      assert.equal((await publishSnapshot(db,other.context)).status,"conflict");
      assert(isDeepStrictEqual((await readOfficialSnapshot(db,winner.context)).run,winner.run));
      assert.equal((await listEvidence(db,other.context)).upper,0);
      const saved=await stageEvidence(db,partial.retry,partial.context);
      assert.equal(saved.sequence,1);
      assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
      assert(isDeepStrictEqual((await snapshot(db))[1],before[1]));
      t.diagnostic("D1 start "+today.date+" end "+(await db.prepare("SELECT date('now','+8 hours') d").first()).d);
    });
  });
}

for(const managed of [true,false]){
  test("0004 registered states survive interrupted 0005 via "+(managed?"migrations":"schema.sql"),async t=>{
    const {dir,migrate,schema,upgrade}=setup(t,4);
    migrate();
    const {old,before}=await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries.slice(0,4));
      const old=await seedFourth(db,Date.now());
      assert.equal((await db.prepare("SELECT date('now','+8 hours') d").first()).d,old.day.date);
      return {old,before:await archiveRows(db)};
    });
    upgrade();
    const ddl=read("migrations/"+files[4]);
    writeFileSync(join(dir,"guards.sql"),ddl.slice(0,ddl.indexOf("CREATE VIEW")));
    schema("generated.json","guards.sql");
    await connected(dir,async db=>{
      assert.deepEqual(await listEvidence(db,old.day),{status:"unconfirmed"});
      assert(isDeepStrictEqual((await readOfficialSnapshot(db,old.day)).run,old.entries[0].run));
      assert(isDeepStrictEqual(await archiveRows(db),before));
    });
    if(managed){migrate();migrate();schema();}
    else{schema();schema("wrangler.access.example.toml");migrate();}
    await connected(dir,async db=>{
      assert.deepEqual((await db.prepare(ledger).all()).results,entries);
      assert(isDeepStrictEqual(await archiveRows(db),before));
      const inactive=old.entries.find(e=>e.kind==="unconfirmed");
      await assert.rejects(db.prepare("UPDATE snapshot_attempts SET parts=parts+1 WHERE envelope=?")
        .bind(inactive.ref.envelopeId).run(),/Immutable snapshot metadata/);
      await verifyUpgrade(db,old);
      assert(isDeepStrictEqual((await archiveRows(db)).slice(0,4),before.slice(0,4)));
      assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
      t.diagnostic("D1 0005 start "+old.day.date+" end "+(await db.prepare("SELECT date('now','+8 hours') d").first()).d);
    });
  });
}
