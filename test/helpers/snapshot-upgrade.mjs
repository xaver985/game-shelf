import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {deal,expected,id,sample} from "./snapshot-fixture.mjs";
import {monitor} from "./snapshot-monitor.mjs";
import {prepareSnapshot,snapshotAttemptKey,stageSnapshot} from "../../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot,sealLocator,
  snapshotIndexKeys} from "../../src/snapshot-publication.mjs";
import {listEvidence,readEvidence,recoverEvidence,stageEvidence} from "../../src/snapshot-evidence.mjs";

// Build genuine v1 packages directly in a 0004-only database. Use the
// previous locator format without requiring a checkout of the old code.
export async function seedFourth(db,now){
  const {scope}=expected,key="X7Ab".repeat(16);
  const date=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(now);
  const day={scope,key,date,reportAt:now,account:()=>scope.account,clock:()=>now};
  assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
  const keys=await snapshotIndexKeys(day,true),entries=[];
  for(const kind of ["winner","pending","partial","unconfirmed","complete","failed","damaged"]){
    const prices=kind==="failed"?new Response(null,{status:500}):[{id:id(1),
      deals:kind==="complete"?[30,35,38].map((amount,i)=>deal(1,40+i,{productId:"standard",
        renewal:{period:"month",price:{currency:"CNY",amount}}})):[deal(1)]}];
    const run=await sample({now,wishes:[1],waitlist:[],prices});
    const options={...day,attemptId:crypto.randomUUID(),rowBudget:1024};
    const pack=await prepareSnapshot(run,options);
    const ref={...options,envelopeId:pack.envelopeId},attempt=await snapshotAttemptKey(ref);
    const seq=entries.length+1,locator=await sealLocator({...ref,...keys},attempt,seq);
    await db.prepare(`INSERT INTO snapshot_evidence
      (scope,archive_day,seq,revision,version,attempt,envelope,reference)
      VALUES(?,?,?,?,1,?,?,?)`).bind(keys.scopeId,date,seq,keys.revision,attempt,ref.envelopeId,locator).run();
    entries.push({kind,seq,run,pack,ref});
    if(kind==="pending")continue;
    let blocks=0;
    const writer=monitor(db,(sql,execute)=>{
      if(kind==="partial"&&sql.includes("INSERT INTO snapshot_blocks")&&++blocks===2||
        (kind==="unconfirmed"||kind==="damaged")&&sql.includes("SET ready=1"))throw Error("paused");
      return execute();
    });
    const staged=await stageSnapshot(writer,pack,ref);
    const unfinished=["partial","unconfirmed","damaged"].includes(kind);
    assert.equal(staged.status,unfinished?"write_failed":"ok");
    if(kind==="winner")assert.equal((await publishSnapshot(db,ref)).status,"published");
    if(kind==="damaged"){
      const change=await db.prepare("UPDATE snapshot_attempts SET manifest=zeroblob(110) WHERE attempt=? AND ready=0")
        .bind(attempt).run();
      assert.equal(change.meta.changes,1);
    }
  }
  return {day,entries};
}

export function archiveRows(db){
  return Promise.all(["revisions","official","evidence_days","evidence","attempts","blocks"].map(async table=>
    (await db.prepare("SELECT * FROM snapshot_"+table+" ORDER BY 1,2,3").bind().all()).results));
}

export async function verifyUpgrade(db,{day,entries}){
  const reader=monitor(db);
  const page=await listEvidence(reader,day);
  assert.equal(page.status,"ok");
  assert.equal(page.coverage,"unknown");
  assert.equal(page.upper,entries.length);
  assert.equal(page.items.length,entries.length);
  const references=new Map(page.items.map(item=>[item.sequence,item.reference]));
  for(const {kind,seq,run} of entries){
    const result=await readEvidence(reader,{...day,reference:references.get(seq)});
    const status={pending:"pending",partial:"incomplete",damaged:"corrupt"}[kind]??"ok";
    assert.equal(result.status,status);
    if(status!=="ok")assert.deepEqual(result,{status});
    else{
      assert.equal(result.candidate,kind!=="failed");
      assert.equal(result.ready,kind!=="unconfirmed");
      assert(isDeepStrictEqual(result.run,run));
      if(kind==="complete")
        assert.deepEqual(result.run.prices.games[0].offers.map(o=>o.renewal.priceMinor).sort(),[3000,3500,3800]);
    }
  }
  assert.equal(reader.stats.writes,0);
  for(const {kind,seq,pack,ref} of entries){
    const reference=references.get(seq);
    if(kind==="damaged"){
      assert.deepEqual(await recoverEvidence(db,{...day,reference}),{status:"corrupt"});
      assert.equal((await stageEvidence(db,pack,ref)).status,"corrupt");
    }
    if(kind==="pending")assert.equal((await stageEvidence(db,pack,ref)).reference,reference);
    if(kind==="partial")assert.equal((await stageSnapshot(db,pack,ref)).status,"ok");
    if(kind==="unconfirmed")assert.equal((await recoverEvidence(db,{...day,reference})).ready,true);
    const result=await readEvidence(db,{...day,reference});
    if(kind==="damaged")assert.deepEqual(result,{status:"corrupt"});
    else assert.equal(result.ready,true);
  }
  assert(isDeepStrictEqual((await listEvidence(db,day)).items.map(x=>x.reference),page.items.map(x=>x.reference)));
  assert(isDeepStrictEqual((await readOfficialSnapshot(db,day)).run,entries[0].run));
}
