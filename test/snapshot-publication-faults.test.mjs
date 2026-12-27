import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {encodeSnapshot} from "../src/snapshot-codec.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {expected,sample,at} from "./helpers/snapshot-fixture.mjs";

const key="A7cc".repeat(16),first=expected.scope.account;
const context=(account=first)=>({...expected,key,scope:{...expected.scope,account},
  account:()=>account,clock:()=>expected.reportAt});
async function change(db,previous,next,status="ok"){
  assert.deepEqual(await changeSnapshotRevision(db,{key,previous,next}),{status});
}
const read=(db,options=context())=>readOfficialSnapshot(db,options);
const claim=(db,ref)=>publishSnapshot(db,ref);
const count=db=>db.sql.prepare("SELECT count(*) n FROM snapshot_official").get().n;
async function staged(db,ctx=context(),run=undefined){
  const options={...ctx,attemptId:crypto.randomUUID()};
  run??=await sample();
  run.scope=ctx.scope;
  const pack=await prepareSnapshot(run,options);
  assert.equal((await stageSnapshot(db,pack,options)).status,"ok");
  return {...options,envelopeId:pack.envelopeId};
}
async function setup(t,beijingDay=()=>expected.date){
  const db=snapshotDb(t,beijingDay),peer=db.second();
  await change(db,null,first);
  return {db,peer,ref:await staged(db)};
}

// Intercept one binding operation at a time, including the gap between
// SQLite's commit and delivery of a successful response.
function intercept(db,hook){
  return {prepare(sql){
    return {bind(...args){
      const op=db.prepare(sql).bind(...args);
      return Object.fromEntries(["all","run"].map(method=>[method,()=>hook(sql,()=>op[method]())]));
    }};
  }};
}
const isClaim=sql=>sql.startsWith("INSERT INTO snapshot_official");
const atClaim=(db,hook)=>intercept(db,(sql,send)=>isClaim(sql)?hook(send):send());

test("activation requires lifecycle authority, current predecessor and an unused revision",async t=>{
  const db=snapshotDb(t,()=>expected.date),peer=db.second(),ref=await staged(db);
  assert.deepEqual(await claim(peer,ref),{status:"account_changed"});
  assert.deepEqual(await read(db),{status:"account_changed"});
  assert.equal(db.sql.prepare("SELECT count(*) n FROM snapshot_revisions").get().n,0);
  await change(db,null,first);
  assert.equal((await claim(peer,ref)).status,"published");
  // Token refresh leaves the opaque revision alone. A new authorization
  // with uncertain identity always allocates another one.
  assert.equal((await read(peer,{...context(),token:"rotated"})).status,"ok");
  await change(peer,first,"B2");
  await change(db,first,"stale","account_changed");
  await change(db,null,"stale","account_changed");
  await change(peer,"B2",first,"conflict");
  assert.deepEqual(await read(db),{status:"account_changed"});
  assert.deepEqual(await read(db,context("B2")),{status:"missing"});
  const b=await staged(peer,context("B2"),await sample({wishes:[],waitlist:[]}));
  assert.equal((await claim(peer,b)).status,"published");
  assert.equal((await read(db,context("B2"))).run.list.byGame.size,0);
  await change(db,"B2","A3");
  await change(peer,"A3","B2","conflict");
  assert.deepEqual(await claim(db,ref),{status:"account_changed"});
  assert.deepEqual(await claim(peer,b),{status:"account_changed"});
  assert.deepEqual(await read(db,context("A3")),{status:"missing"});
  assert.equal((await claim(db,await staged(peer,context("A3")))).status,"published");
  assert.equal(count(db),3);
});

for(const timing of ["before","after","reading"]){
  test("a second connection switches revision "+timing+" the publication boundary",async t=>{
    const {db,peer,ref}=await setup(t);
    let switched=false;
    async function swap(){await change(peer,first,"B2");switched=true;}
    const writer=atClaim(db,async send=>{
      if(timing==="before")await swap();
      const ack=await send();
      if(timing==="after")await swap();
      return ack;
    });
    if(timing==="reading"){
      assert.equal((await claim(writer,ref)).status,"published");
      const reader=intercept(db,async(sql,send)=>{
        const result=await send();
        if(!switched&&sql.includes("AS payload"))await swap();
        return result;
      });
      assert.deepEqual(await read(reader),{status:"account_changed"});
    }else assert.deepEqual(await claim(writer,ref),{status:"account_changed"});
    assert(switched);
    assert.equal(count(peer),timing==="before"?0:1);
    assert.deepEqual(await read(peer,context("B2")),{status:"missing"});
    assert.deepEqual(await claim(db,ref),{status:"account_changed"});
  });
}

for(const mode of ["throw before","zero","false success","lost ack","lost ack and read","lost read"]){
  test("the stored winner decides publication after "+mode,async t=>{
    const {db,peer,ref}=await setup(t);
    let called=0;
    const fault=intercept(db,async(sql,send)=>{
      if(isClaim(sql)){
        called++;
        if(mode==="throw before")throw Error("private");
        if(mode==="zero"||mode==="false success")return {success:true,meta:{changes:mode==="zero"?0:1}};
        const ack=await send();
        if(mode.startsWith("lost ack"))throw Error("private");
        return ack;
      }
      if(called&&mode.endsWith("read"))throw Error("private");
      return send();
    });
    assert.deepEqual(await claim(fault,ref),{status:mode==="lost ack"?"already_published":"unconfirmed"});
    assert.equal(called,1);
    assert.equal(count(peer),Number(mode.startsWith("lost")));
    assert.equal((await claim(peer,ref)).status,mode.startsWith("lost")?"already_published":"published");
    assert.equal(count(db),1);
    assert.equal((await read(db)).status,"ok");
  });
}

test("a lost response on a zero-change insert reveals the other client’s committed winner",async t=>{
  const {db,peer,ref}=await setup(t);
  const other=await staged(peer,context(),await sample({wishes:[],waitlist:[]}));
  let changes;
  const fault=atClaim(db,async send=>{
    assert.equal((await claim(peer,other)).status,"published");
    changes=(await send()).meta.changes;
    throw Error("response dropped");
  });
  assert.deepEqual(await claim(fault,ref),{status:"conflict"});
  assert.equal(changes,0);
  assert.equal((await read(db)).run.list.byGame.size,0);
});

test("a clock crossing midnight during verification prevents the first claim",async t=>{
  const {db,ref}=await setup(t);
  let time=expected.reportAt;
  const raced=intercept(db,async(sql,send)=>{
    if(sql.includes("AS payload"))time=Date.parse("2036-03-02T00:00:00+08:00");
    return send();
  });
  assert.deepEqual(await claim(raced,{...ref,clock:()=>time}),{status:"expired"});
  assert.equal(count(db),0);
});

for(const sql of [
  "UPDATE snapshot_blocks SET payload=zeroblob(length(payload))",
  "DELETE FROM snapshot_blocks WHERE part=0",
  "UPDATE snapshot_attempts SET manifest=zeroblob(110)",
  "UPDATE snapshot_attempts SET ready=0"
]){
  test("the conditional claim rejects a verified row changed out of band by "+sql,async t=>{
    const {db,peer,ref}=await setup(t);
    let changes;
    const race=atClaim(db,async send=>{
      peer.sql.exec(sql);
      const ack=await send();
      changes=ack.meta.changes;
      return ack;
    });
    assert.deepEqual(await claim(race,ref),{status:"unconfirmed"});
    assert.equal(changes,0);
    assert.equal(count(peer),0);
    assert.equal((await claim(peer,ref)).status,sql.includes("ready")?"not_ready":"corrupt");
  });
}

test("the sealed locator is bound to the original attempt, scope, date and exact envelope",async t=>{
  const {db,peer,ref}=await setup(t);
  assert.deepEqual(await claim(db,{...ref,envelopeId:"1".repeat(64)}),{status:"corrupt"});
  for(const [field,value] of Object.entries({currency:"USD",source:"other",group:"other",market:"US",version:2})){
    assert.deepEqual(await claim(db,{...ref,scope:{...ref.scope,[field]:value}}),{status:"invalid"});
  }
  assert.equal(count(db),0);
  assert.equal((await claim(db,ref)).status,"published");
  const row=db.sql.prepare("SELECT * FROM snapshot_official").get();
  for(const raw of [first,ref.attemptId,key,"https://store.invalid/"]){
    for(const value of Object.values(row))
      assert(!(typeof value==="string"?value.includes(raw):value instanceof Uint8Array&&Buffer.from(value).includes(raw)));
  }
  const alternate=await staged(peer);
  const retarget=(attempt,envelope)=>db.sql.prepare("UPDATE snapshot_official SET attempt=?,envelope=?").run(attempt,envelope);
  const attempt=db.sql.prepare("SELECT attempt FROM snapshot_attempts WHERE envelope=?").get(alternate.envelopeId);
  retarget(attempt.attempt,alternate.envelopeId);
  assert.deepEqual(await read(peer),{status:"corrupt"});
  assert.deepEqual(await claim(db,alternate),{status:"corrupt"});
  retarget(row.attempt,row.envelope);
  db.sql.exec("UPDATE snapshot_official SET archive_day='2036-03-02'");
  assert.deepEqual(await read(peer,{...context(),date:"2036-03-02",clock:()=>at+86400000}),{status:"corrupt"});
  db.sql.exec("UPDATE snapshot_official SET archive_day='2036-03-01',reference=zeroblob(length(reference))");
  assert.deepEqual(await read(peer),{status:"corrupt"});
  assert.deepEqual(await claim(peer,ref),{status:"corrupt"});
  assert.equal(count(peer),1);
});

test("a corrupt winner never falls back to a complete rerun",async t=>{
  const {db,peer,ref}=await setup(t);
  assert.equal((await claim(db,ref)).status,"published");
  const repeat=await staged(db);
  peer.sql.prepare("DELETE FROM snapshot_blocks WHERE envelope=?").run(ref.envelopeId);
  assert.deepEqual(await read(db),{status:"corrupt"});
  assert.deepEqual(await claim(db,repeat),{status:"corrupt"});
  assert.equal(count(db),1);
});

test("a substituted reference cannot cross account revisions even with both valid packages staged",async t=>{
  const {db,peer,ref}=await setup(t);
  assert.equal((await claim(db,ref)).status,"published");
  const firstRow=db.sql.prepare("SELECT * FROM snapshot_official").get();
  await change(peer,first,"B2");
  const next=context("B2");
  assert.equal((await claim(peer,await staged(peer,next))).status,"published");
  db.sql.prepare("UPDATE snapshot_official SET reference=?,attempt=?,envelope=? WHERE scope<>?")
    .run(firstRow.reference,firstRow.attempt,firstRow.envelope,firstRow.scope);
  assert.deepEqual(await read(db,next),{status:"corrupt"});
  assert.deepEqual(await read(db),{status:"account_changed"});
});

test("the default clock uses the database Beijing day at statement execution",async t=>{
  const {db,ref}=await setup(t);
  const clock=Date.now;
  t.mock.method(Date,"now",()=>expected.reportAt);
  let observed=false;
  db.sql.function("date",(source,modifier)=>{
    observed=source==="now"&&modifier==="+8 hours";
    return "2036-03-02";
  });
  assert.deepEqual(await claim(db,{...ref,clock:undefined}),{status:"unconfirmed"});
  assert(observed);
  assert.equal(count(db),0);
  Date.now.mock.restore();
  assert.equal(Date.now,clock);
});

for(const mode of ["default","Date.now","wrapped"]){
  test("the database checks the Beijing day after binding with clock "+mode,async t=>{
    const midnight=Date.parse("2036-03-02T00:00:00+08:00");
    let instant=midnight-1,calls=0,changes;
    const {db,peer,ref}=await setup(t,()=>{
      calls++;
      return instant<midnight?expected.date:"2036-03-02";
    });
    t.mock.method(Date,"now",()=>instant);
    const clock=mode==="default"?undefined:mode==="Date.now"?Date.now:()=>Date.now();
    const delayed=atClaim(db,async send=>{
      instant=midnight;
      changes=(await send()).meta.changes;
      return {success:true,meta:{changes}};
    });
    assert.deepEqual(await claim(delayed,{...ref,clock}),{status:"expired"});
    assert.equal(changes,0);
    assert(calls>0);
    assert.equal(count(peer),0);
    assert.deepEqual(await read(peer,{...context(),clock}),{status:"missing"});
  });
}

test("a delayed acknowledgement across midnight confirms the committed day only",async t=>{
  let instant=expected.reportAt,dbDate=expected.date,changes;
  const {db,peer,ref}=await setup(t,()=>dbDate);
  const other=await staged(peer);
  const clock=()=>instant;
  const interrupted=atClaim(db,async send=>{
    changes=(await send()).meta.changes;
    instant=Date.parse("2036-03-02T00:00:00+08:00");
    dbDate="2036-03-02";
    throw Error("response lost");
  });
  assert.deepEqual(await claim(interrupted,{...ref,clock}),{status:"already_published"});
  assert.equal(changes,1);
  assert.deepEqual(await claim(peer,{...ref,clock}),{status:"already_published"});
  assert.deepEqual(await claim(peer,{...other,clock}),{status:"conflict"});
  assert.equal((await read(peer,{...context(),clock})).status,"ok");
  assert.deepEqual(await read(peer,{...context(),date:dbDate,clock}),{status:"missing"});
  assert.equal(count(peer),1);
});

test("a fresh process uses only trusted context to recover the day from a read-only file",async t=>{
  const db=snapshotDb(t,()=>expected.date),run=await sample();
  await change(db,null,first);
  assert.equal((await claim(db,await staged(db,context(),run))).status,"published");
  const path=db.sql.location();
  db.sql.close();
  const {scope,date,reportAt}=expected;
  const result=execFileSync(process.execPath,[fileURLToPath(new URL("./helpers/snapshot-cold.mjs",import.meta.url))],{
    env:{SYNTHETIC_CONTEXT:JSON.stringify({path,scope,date,key,reportAt})},encoding:"utf8",timeout:15000
  });
  assert.equal(result,encodeSnapshot(run));
});
