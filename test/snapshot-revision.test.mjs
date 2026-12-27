import test from "node:test";
import assert from "node:assert/strict";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {expected,sample} from "./helpers/snapshot-fixture.mjs";

const key="T4x9".repeat(16),a1=expected.scope.account,b2="B2",a3="A3";
const context=account=>({...expected,key,scope:{...expected.scope,account},
  account:()=>account,clock:()=>expected.reportAt});
const history=db=>db.sql.prepare("SELECT seq,revision,edits FROM snapshot_revisions ORDER BY seq").all();
const change=(db,previous,next)=>changeSnapshotRevision(db,{key,previous,next});
async function expectChange(db,previous,next,status){
  assert.deepEqual(await change(db,previous,next),{status});
}
async function expectRead(db,account,status){
  assert.deepEqual(await readOfficialSnapshot(db,context(account)),{status});
}

// Interpose at the binding boundary so an executed statement really does
// commit or read the database before its response goes missing.
function intercept(db,method,hook){
  return {prepare(sql){
    return {bind(...args){
      const op=db.prepare(sql).bind(...args);
      return {...op,[method]:()=>hook(()=>op[method]())};
    }};
  }};
}

for(const previous of [null,a1]){
  const action=previous?"switch":"initialization";
  async function setup(t){
    const db=snapshotDb(t);
    if(previous)await expectChange(db,null,a1,"ok");
    return db;
  }

  for(const method of ["run","all"])for(const fault of ["before","after","failed response"]){
    const operation=method==="run"?"insert":"confirmation";
    test("revision "+action+" retries after "+operation+" fault ("+fault+")",async t=>{
      const db=await setup(t),before=history(db);
      let hits=0;
      const broken=intercept(db,method,async send=>{
        hits++;
        if(fault==="before")throw Error("interrupted");
        const response=await send();
        if(fault==="after")throw Error("lost response");
        return {...response,success:false};
      });
      await expectChange(broken,previous,b2,"unconfirmed");
      assert.equal(hits,1);
      db.sql.close();
      const peer=db.second(),committed=method==="all"||fault!=="before";
      const saved=history(peer);
      assert.deepEqual(saved.slice(0,before.length),before);
      assert.equal(saved.length,before.length+Number(committed));
      await expectRead(peer,b2,committed?"missing":"account_changed");
      await expectChange(peer,previous,b2,committed?"already_active":"ok");
      const confirmed=history(peer);
      if(committed)assert.deepEqual(confirmed,saved);
      assert.equal(confirmed.length,before.length+1);
      const fresh=db.second();
      await expectChange(fresh,previous,b2,"already_active");
      assert.deepEqual(history(fresh),confirmed);
      await expectRead(fresh,b2,"missing");
      if(previous)await expectRead(fresh,previous,"account_changed");
    });
  }

  for(const same of [true,false]){
    test("concurrent revision "+action+" with "+(same?"identical":"distinct")+" targets",async t=>{
      const db=await setup(t),targets=[b2,same?b2:a3];
      const gate=Promise.withResolvers();
      let waiting=0;
      const clients=[db,db.second()].map(client=>intercept(client,"run",async send=>{
        if(++waiting===2)gate.resolve();
        await gate.promise;
        return send();
      }));
      const responses=await Promise.all(clients.map((client,i)=>change(client,previous,targets[i])));
      const winner=responses.findIndex(r=>r.status==="ok");
      assert.notEqual(winner,-1);
      assert.deepEqual(responses[1-winner],{status:same?"already_active":"account_changed"});
      const fresh=db.second(),saved=history(fresh);
      assert.equal(saved.length,previous?2:1);
      await expectRead(fresh,targets[winner],"missing");
      if(!same)await expectRead(fresh,targets[1-winner],"account_changed");
      await expectChange(fresh,previous,targets[winner],"already_active");
      assert.deepEqual(history(fresh),saved);
    });
  }
}

test("only the immediately preceding revision can confirm a retry across sequence gaps",async t=>{
  const db=snapshotDb(t);
  await expectChange(db,null,a1,"ok");
  db.sql.exec("UPDATE snapshot_revisions SET seq=7");
  await expectChange(db,null,a1,"already_active");
  await expectChange(db,a1,b2,"ok");
  await expectChange(db,b2,a3,"ok");
  db.sql.exec("UPDATE snapshot_revisions SET seq=43 WHERE seq=(SELECT max(seq) FROM snapshot_revisions)");
  const peer=db.second(),saved=history(peer);
  await expectChange(peer,b2,a3,"already_active");
  for(const previous of [null,a1,"unrelated"])await expectChange(peer,previous,a3,"account_changed");
  await expectChange(peer,null,"fresh","account_changed");
  await expectChange(peer,a1,b2,"account_changed");
  await expectChange(peer,null,a1,"account_changed");
  for(const next of [a1,b2,a3])await expectChange(peer,a3,next,"conflict");
  assert.deepEqual(history(peer),saved);
  await expectRead(peer,a3,"missing");
});

test("a revision overtaken before confirmation cannot report success or roll back its successor",async t=>{
  const db=snapshotDb(t),peer=db.second();
  await expectChange(db,null,a1,"ok");
  let switched=false;
  const delayed=intercept(db,"all",async send=>{
    await expectChange(peer,b2,a3,"ok");
    switched=true;
    return send();
  });
  await expectChange(delayed,a1,b2,"account_changed");
  assert(switched);
  await expectChange(db.second(),a1,b2,"account_changed");
  assert.equal(history(peer).length,3);
  await expectRead(peer,a3,"missing");
});

test("A1 to B2 to A3 keeps previous daily snapshots inaccessible after lost switch responses",async t=>{
  const db=snapshotDb(t,()=>expected.date);
  await expectChange(db,null,a1,"ok");
  for(const [previous,next] of [[a1,b2],[b2,a3]]){
    const ctx=context(previous),options={...ctx,attemptId:crypto.randomUUID()};
    const run=await sample();
    run.scope=ctx.scope;
    const pack=await prepareSnapshot(run,options);
    assert.equal((await stageSnapshot(db,pack,options)).status,"ok");
    const ref={...options,envelopeId:pack.envelopeId};
    assert.deepEqual(await publishSnapshot(db,ref),{status:"published"});
    assert.equal((await readOfficialSnapshot(db.second(),ctx)).status,"ok");
    const broken=intercept(db,"run",async send=>{await send();throw Error("lost response");});
    await expectChange(broken,previous,next,"unconfirmed");
    const fresh=db.second();
    await expectRead(fresh,next,"missing");
    await expectChange(fresh,previous,next,"already_active");
    await expectRead(fresh,previous,"account_changed");
    assert.deepEqual(await publishSnapshot(fresh,ref),{status:"account_changed"});
    await expectChange(fresh,next,previous,"conflict");
  }
  const client=db.second();
  await expectChange(client,a1,b2,"account_changed");
  await expectChange(client,a3,a1,"conflict");
  await expectRead(client,a1,"account_changed");
  await expectRead(client,b2,"account_changed");
  await expectRead(client,a3,"missing");
  assert.equal(history(client).length,3);
  assert.equal(client.sql.prepare("SELECT count(*) n FROM snapshot_official").get().n,2);
});
