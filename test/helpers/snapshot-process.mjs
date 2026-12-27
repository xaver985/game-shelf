// Separate sessions, no saved references, fixtures or business hashes passed to the reader.
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {binding} from "./snapshot-db.mjs";
import {deal,id,sample} from "./snapshot-fixture.mjs";
import {prepareSnapshot} from "../../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../../src/snapshot-publication.mjs";
import {stageEvidence,listEvidence,readEvidence} from "../../src/snapshot-evidence.mjs";

const [action,file]=process.argv.slice(2);
const {key,scope,date,reportAt}=JSON.parse(readFileSync(0,"utf8"));
const day={key,scope,date,account:()=>scope.account,clock:()=>reportAt};
const sql=new DatabaseSync(file,{readOnly:action==="read"});
sql.function("date",(src,offset)=>src==="now"&&offset==="+8 hours"?date:null);
const db=binding(sql);

if(action==="read"){
  const winner=await readOfficialSnapshot(db,day);
  assert.equal(winner.status,"ok");
  for(const limit of [1,2]){
    let cursor;
    const seen=[];
    do{
      const page=await listEvidence(db,{...day,limit,cursor});
      assert.equal(page.status,"ok");
      assert(page.items.length>0&&page.items.length<=limit);
      for(const {sequence,reference,state} of page.items){
        const result=await readEvidence(db,{...day,reference});
        assert.equal(result.status,"ok");
        const {run}=result;
        seen.push(sequence);
        assert.equal(result.ready,sequence!==2);
        assert.equal(state,sequence===2?"staging":"ready_unverified");
        assert.equal(result.candidate,sequence<=3);
        assert.equal(run.status,sequence<=3?"complete":"failed");
        if(sequence===1)assert.deepEqual(run,winner.run);
        if(sequence===2){
          assert([run.mapping,run.list.byGame,run.ownership.byGame,run.ownership.evidence].every(m=>m instanceof Map));
          assert.deepEqual(run.prices.games[0].offers.map(o=>o.renewal.priceMinor).sort(),[3000,3500,3800]);
        }
        if(sequence===3)assert.equal(run.prices.games[0].offers[0].priceMinor,2500);
        if(sequence===4)assert.equal(run.diagnostics.error.status,500);
        if(sequence===5)assert.equal(run.restartRequired,true);
      }
      cursor=page.nextCursor;
      assert(seen.length<=5);
    }while(cursor);
    assert.deepEqual(seen,[5,4,3,2,1]);
  }
  assert.equal(winner.run.prices.games[0].offers[0].priceMinor,4000);
  assert.equal(sql.prepare("SELECT total_changes() n").get().n,0);
}else{
  async function save(run,publication,stop=false){
    const opts={...day,reportAt,attemptId:crypto.randomUUID(),rowBudget:1024};
    const pack=await prepareSnapshot(run,opts);
    const writer=stop?{prepare(text){
      // Terminate the process after the last block, before the ready write.
      if(/UPDATE snapshot_attempts SET ready/.test(text))process.exit(73);
      return db.prepare(text);
    }}:db;
    const saved=await stageEvidence(writer,pack,opts);
    assert.equal(saved.status,"ok");
    if(publication)assert.equal((await publishSnapshot(db,{...opts,envelopeId:pack.envelopeId})).status,publication);
  }
  const quote=(now,...deals)=>sample({now,wishes:[1],waitlist:[],prices:[{id:id(1),deals}]});
  const thin=(amount,extra)=>deal(1,amount,{productId:"standard",renewal:"month",...extra});
  const now=reportAt-3600000;
  if(action==="interrupt"){
    sql.exec(readFileSync("schema.sql","utf8"));
    assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
    await save(await quote(now,thin(40)),"published");
    await save(await quote(now-1000,...[30,35,38].map((amount,i)=>thin(40+i,
      {renewal:{period:"month",price:{amount,currency:"CNY"}}}))),null,true);
    assert.fail("missing interruption");
  }else{
    await save(await quote(now,thin(25,{expiry:new Date(reportAt+3600000).toISOString()})),"conflict");
    await save(await sample({now,prices:new Response(null,{status:500})}));
    await save(await sample({now,prices:{restartRequired:true}}));
  }
}
sql.close();
