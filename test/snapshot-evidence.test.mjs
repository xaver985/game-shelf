import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,readdirSync} from "node:fs";
import {binding,snapshotDb} from "./helpers/snapshot-db.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {at,deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot,readSnapshot} from "../src/snapshot-store.mjs";
import {stageEvidence,listEvidence,readEvidence,recoverEvidence} from "../src/snapshot-evidence.mjs";

const key="T4x9".repeat(16),{scope,date,reportAt}=expected;
const day={scope,key,date,account:()=>scope.account,clock:()=>reportAt};
const prior={...day,date:"2036-02-29"};
const revision=(db,previous=null,next=scope.account)=>changeSnapshotRevision(db,{key,previous,next});
const count=(db,table)=>db.sql.prepare("SELECT count(*) n FROM snapshot_"+table).get().n;
const page=(db,limit=1,cursor)=>listEvidence(db,{...day,limit,cursor});
const open=(db,reference)=>readEvidence(db,{...day,reference});
async function active(t){
  const db=snapshotDb(t,()=>date);
  assert.equal((await revision(db)).status,"ok");
  return db;
}
async function fixture(run,options={}){
  const opts={...day,attemptId:crypto.randomUUID(),reportAt,rowBudget:1024,...options};
  run??=await sample();
  const pack=await prepareSnapshot(run,opts);
  return {run,pack,opts,save:db=>stageEvidence(db,pack,opts),ref:{...opts,envelopeId:pack.envelopeId}};
}
const patterns={register:/INSERT INTO snapshot_evidence/,reserve:/INSERT INTO snapshot_attempts/,
  block:/INSERT INTO snapshot_blocks/,ready:/UPDATE snapshot_attempts SET ready/,
  locator:/SELECT \* FROM snapshot_inventory WHERE attempt/,verify:/AS payload/,
  head:/AS tail/,list:/ORDER BY seq DESC LIMIT \?/};

function once(db,point,action,n=1){
  return monitor(db,(text,execute)=>patterns[point].test(text)&&--n===0?action(execute):execute());
}
function interrupt(db,point,after=false,n=1){
  return once(db,point,async execute=>{
    if(after)await execute();
    throw Error("private synthetic database details");
  },n);
}

test("all 0004 interruption points fail closed, preserving old APIs and the original formal winner",async()=>{
  const files=readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort()
    .map(f=>readFileSync("migrations/"+f,"utf8"));
  const steps=files[3].split(/(?=^CREATE )/m);
  const run=await sample(),winner=await fixture(run),other=await fixture(run);
  for(let n=0;n<steps.length;n++){
    const sql=new DatabaseSync(":memory:"),db=binding(sql);
    try{
      sql.function("date",(src,offset)=>src==="now"&&offset==="+8 hours"?date:null);
      sql.exec(files.slice(0,2).join(""));
      assert.equal((await stageSnapshot(db,winner.pack,winner.opts)).status,"ok");
      sql.exec(files[2]);
      assert.equal((await revision(db)).status,"ok");
      assert.equal((await publishSnapshot(db,winner.ref)).status,"published");
      sql.exec(steps.slice(0,n).join(""));
      assert.equal((await other.save(db)).status,"unconfirmed");
      assert.equal((await page(db)).status,"unconfirmed");
      assert.equal(sql.prepare("SELECT count(*) n FROM snapshot_attempts").get().n,1);
      sql.exec(files[3]);
      sql.exec(files.join(""));
      assert.deepEqual((await readOfficialSnapshot(db,day)).run,run);
      assert.deepEqual(await page(db),{status:"ok",items:[],coverage:"unknown",upper:0,nextCursor:null});
      assert.equal((await other.save(db)).sequence,1);
      assert.deepEqual((await readSnapshot(db,winner.ref)).run,run);
      assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(),[]);
    }finally{sql.close();}
  }
});

test("an uninitialized account cannot register, even after a wrong predecessor",async t=>{
  const db=snapshotDb(t);
  assert.equal((await revision(db,"wrong")).status,"unconfirmed");
  const item=await fixture();
  assert.equal((await item.save(db)).status,"account_changed");
  assert.equal((await page(db)).status,"account_changed");
  assert.equal(count(db,"attempts")+count(db,"evidence"),0);
  assert.equal((await revision(db)).status,"ok");
  assert.equal((await revision(db)).status,"already_active");
  const empty=await fixture(await sample({wishes:[],waitlist:[]}));
  const saved=await empty.save(db);
  assert.equal(saved.candidate,true);
  const result=await open(db,saved.reference);
  assert.equal(result.run.prices.games.length,0);
  assert.equal(result.candidate,true);
  assert.equal(count(db,"official"),0);
});

for(const point of ["register","locator","reserve","block","verify","ready","head"]){
  for(const after of [false,true]){
    test("reopen after "+point+" failure "+(after?"after":"before")+" execution",async t=>{
      const db=await active(t),item=await fixture();
      const observed=interrupt(db,point,after,point==="block"?2:point==="head"?3:1);
      const reply=await item.save(observed);
      db.sql.close();
      const peer=db.second(),first=await page(peer);
      assert.equal(first.status,"ok");
      if(point==="register"&&!after){
        assert.deepEqual(reply,{status:"unconfirmed"});
        assert.equal(first.items.length,0);
        assert.equal(count(peer,"attempts"),0);
      }else{
        assert.equal(first.items.length,1);
        const {state,reference}=first.items[0],result=await open(peer,reference);
        if(point==="locator"||point==="reserve"&&!after){
          assert.equal(state,"pending");
          assert.deepEqual(result,{status:"pending"});
          assert.equal(count(peer,"attempts"),0);
        }else if(point==="block"||point==="reserve"){
          assert.equal(state,"staging");
          assert.deepEqual(result,{status:"incomplete"});
          assert.equal(count(peer,"blocks"),point==="reserve"?0:after?2:1);
          assert.deepEqual(await recoverEvidence(peer,{...day,reference}),{status:"incomplete"});
        }else{
          assert.deepEqual(result.run,item.run);
          assert.equal(result.candidate,true);
          const ready=point!=="verify"&&(point!=="ready"||after);
          assert.equal(state,ready?"ready_unverified":"staging");
          assert.equal(result.ready,ready);
          if(!ready){
            const repaired=await recoverEvidence(interrupt(peer,"ready",true),{...day,reference});
            assert.equal(repaired.ready,true);
            assert.equal((await recoverEvidence(peer,{...day,reference})).ready,true);
          }
        }
        if(point==="head"||point==="locator")assert.deepEqual(reply,{status:"unconfirmed"});
        if(point==="register"||point==="ready"&&after)assert.equal(reply.ready,true);
        if(reply.reference)assert.equal(reply.reference,reference);
      }
      const retry=await item.save(peer);
      assert.equal(retry.status,"ok");
      assert.equal(retry.sequence,1);
      assert.equal(count(peer,"evidence"),1);
      assert.equal(count(peer,"official"),0);
      assert.equal((await page(peer)).items[0].reference,retry.reference);
    });
  }
}

test("an interrupted pending registration protects its ID from a competing legacy or indexed package",async t=>{
  const db=await active(t),a=await fixture(),b=await fixture(undefined,{attemptId:a.opts.attemptId});
  const first=await a.save(interrupt(db,"reserve"));
  assert.equal(first.status,"pending");
  assert.equal((await b.save(db)).status,"conflict");
  assert.equal((await stageSnapshot(db,b.pack,b.opts)).status,"write_failed");
  assert.equal(count(db,"attempts"),0);
  assert.equal((await a.save(db)).reference,first.reference);
  assert.equal((await stageSnapshot(db,b.pack,b.opts)).status,"conflict");
  const yesterday=await fixture(await sample({now:at-86400000}),{...prior,attemptId:a.opts.attemptId});
  assert.equal((await yesterday.save(db)).status,"conflict");
  assert.equal((await listEvidence(db,prior)).upper,0);
  const old=await fixture();
  assert.equal((await stageSnapshot(db,old.pack,old.opts)).status,"ok");
  assert.equal((await (await fixture(undefined,{attemptId:old.opts.attemptId})).save(db)).status,"conflict");
  assert.equal(count(db,"evidence"),1);
  assert.equal((await old.save(db)).sequence,2);
});

for(const mode of ["identical","different","resealed"]){
  test("two writers competing for the same sequence with "+mode+" packages",async t=>{
    const db=await active(t),peer=db.second(),a=await fixture();
    const b=mode==="identical"?a:await fixture(undefined,mode==="different"?{}:{attemptId:a.opts.attemptId});
    let other;
    const first=await a.save(once(db,"register",async execute=>{
      other=await b.save(peer);
      return execute();
    }));
    assert.equal(other.sequence,1);
    assert.equal(first.status,mode==="resealed"?"conflict":"ok");
    assert.equal(count(db,"evidence"),mode==="different"?2:1);
    if(mode!=="resealed"){
      assert.equal(first.sequence,mode==="different"?2:1);
      assert.equal(first.reference===other.reference,mode==="identical");
    }
    assert.equal((await b.save(db)).reference,other.reference);
  });
}

test("keyset pages pin identities including half packages, ignore later appends and expose live state",async t=>{
  const db=await active(t),peer=db.second(),rounds=[];
  for(let i=0;i<5;i++){
    const entry=await fixture();
    rounds.push(entry);
    assert.equal((await entry.save(i===3||i===1?interrupt(db,"block",false,2):db)).sequence,i+1);
    if(i===2)assert.equal((await (await fixture(await sample({now:at-86400000}),prior)).save(db)).sequence,1);
  }
  const a=await page(db,2);
  assert.deepEqual(a.items.map(i=>i.state),["ready_unverified","staging"]);
  assert.deepEqual(a.items.map(i=>i.sequence),[5,4]);
  for(const index of [3,1])assert.equal((await rounds[index].save(peer)).sequence,index+1);
  assert.equal((await (await fixture()).save(peer)).sequence,6);
  const b=await page(db,2,a.nextCursor),c=await page(peer,2,b.nextCursor);
  assert.deepEqual([b.upper,c.upper,c.nextCursor],[5,5,null]);
  assert.deepEqual(b.items.map(i=>i.state),["ready_unverified","ready_unverified"]);
  assert.deepEqual([...a.items,...b.items,...c.items].map(i=>i.sequence),[5,4,3,2,1]);
  assert.equal((await open(db,a.items[1].reference)).ready,true);
  assert.equal((await page(db)).items[0].sequence,6);
});

test("bounded keyset plans never scan the ledger or retrieve block payloads",async t=>{
  const db=await active(t),rows=[];
  for(let i=1;i<=21;i++)rows.push(await (await fixture(undefined,{attemptId:"私".repeat(84)+i})).save(db));
  const plans=[];
  const tracked=monitor(db,async(text,execute)=>{
    assert(!/\bOFFSET\b|snapshot_blocks/i.test(text));
    plans.push(...db.sql.prepare("EXPLAIN QUERY PLAN "+text).all().map(row=>row.detail));
    return execute();
  });
  const page1=await page(tracked,20),page2=await page(tracked,20,page1.nextCursor);
  assert.equal(page1.status,"ok");
  assert.equal(page1.items.length,20);
  assert.equal(page2.items[0].reference,rows[0].reference);
  assert.equal(tracked.stats.reads,6);
  assert.equal(tracked.stats.writes,0);
  assert(tracked.stats.maxBlob<=284);
  assert(Buffer.byteLength(JSON.stringify(page1))<=4096);
  assert(plans.some(s=>s.includes("SEARCH e USING PRIMARY KEY (scope=? AND archive_day=? AND seq<?)")));
  assert(!plans.some(s=>/SCAN e\b|SCAN a\b|USE TEMP/.test(s)));
  t.diagnostic([...new Set(plans)].join(" | "));
});

test("canonical tokens bind page size, day, identity and purpose without plaintext IDs",async t=>{
  const db=await active(t),a=await fixture(),b=await fixture(),one=await a.save(db);
  await b.save(db);
  const {items,nextCursor}=await page(db);
  const masked=JSON.stringify([items,nextCursor,db.sql.prepare("SELECT * FROM snapshot_evidence").all()]);
  for(const s of [a.opts.attemptId,b.opts.attemptId,scope.account,key,"store.invalid","standard","春季"])
    assert(!masked.includes(s));
  for(const token of [items[0].reference,nextCursor]){
    const changed=token.slice(0,-1)+(token.endsWith("0")?"1":"0");
    for(const bad of [changed,"0"+token,token+"\n","9".repeat(10000),{},0,"",token.replace(/^2/,"1")]){
      assert.equal((await page(db,1,bad)).status,"invalid");
      assert.equal((await open(db,bad)).status,"invalid");
    }
  }
  for(const n of [0,-1,1.1,21,Number.MAX_SAFE_INTEGER,"1",null])assert.equal((await page(db,n)).status,"invalid");
  assert.equal((await page(db,2,nextCursor)).status,"invalid");
  assert.equal((await page(db,1,one.reference)).status,"invalid");
  assert.equal((await open(db,nextCursor)).status,"invalid");
  assert.equal((await listEvidence(db,{...prior,cursor:nextCursor,limit:1})).status,"invalid");
  assert.equal((await (await fixture(await sample({now:at-86400000}),prior)).save(db)).sequence,1);
  assert.equal((await readEvidence(db,{...prior,reference:one.reference})).status,"invalid");
  for(const override of [{source:"other"},{group:"all"},{market:"US"},{currency:"USD"},{version:2}]){
    const wrong={...day,scope:{...scope,...override}};
    assert.equal((await listEvidence(db,wrong)).status,"invalid");
    assert.equal((await readEvidence(db,{...wrong,reference:one.reference})).status,"invalid");
  }
  assert.equal((await readEvidence(db,{...day,key:"G4f9".repeat(16),reference:one.reference})).status,"account_changed");
  assert.equal((await listEvidence(db,{...day,date:"2036-02-30"})).status,"invalid");
});

test("foreign, malformed and mutated input never poisons a fresh registration",async t=>{
  const db=await active(t),a=await fixture();
  for(const opts of [{attemptId:"z".repeat(257)},{date:prior.date},{attemptId:"wrong"},
    {key:"X7Ab".repeat(16)},{reportAt:NaN}]){
    assert.equal((await stageEvidence(db,a.pack,{...a.opts,...opts})).status,"invalid");
  }
  const bad=structuredClone(a.pack);
  bad.blocks[0][80]^=1;
  assert.equal((await stageEvidence(db,bad,a.opts)).status,"invalid");
  assert.equal(count(db,"evidence")+count(db,"attempts"),0);
  const promise=a.save(db);
  a.pack.blocks[0].fill(1);
  a.pack.manifest.fill(2);
  a.opts.attemptId="changed";
  assert.equal((await promise).status,"ok");
  assert.equal((await readSnapshot(db,a.ref)).status,"ok");
});

test("A1 to B2 to A3 retires pages, references, writes and completion authority",async t=>{
  const db=await active(t),a=await fixture();
  const {reference}=await a.save(interrupt(db,"ready"));
  await (await fixture()).save(db);
  const {nextCursor}=await page(db);
  let account=scope.account;
  for(const next of ["B2","A3"]){
    assert.equal((await revision(db,account,next)).status,"ok");
    account=next;
    const ctx={...day,scope:{...scope,account},account:()=>account};
    const run=await sample();
    run.scope.account=account;
    const entry=await fixture(run,{...ctx,attemptId:a.opts.attemptId});
    assert.equal((await entry.save(db)).sequence,1);
    assert.equal((await listEvidence(db,{...ctx,cursor:nextCursor,limit:1})).status,"invalid");
    assert.equal((await readEvidence(db,{...ctx,reference})).status,"invalid");
    assert.equal((await recoverEvidence(db,{...ctx,reference})).status,"invalid");
    assert.equal((await open(db,reference)).status,"account_changed");
    assert.equal((await a.save(db)).status,"account_changed");
    assert.equal((await page(db)).status,"account_changed");
  }
  assert.equal(db.sql.prepare("SELECT count(*) n FROM snapshot_attempts WHERE ready=0").get().n,1);
});

for(const point of ["register","reserve","block","ready","list","verify","recover"]){
  test("an independent revision change stops "+point+" at SQL execution or delivery",async t=>{
    const db=await active(t),peer=db.second(),item=await fixture();
    const read=["list","verify","recover"].includes(point);
    const saved=read&&await item.save(point==="recover"?interrupt(db,"ready"):db);
    const client=once(db,point==="recover"?"ready":point,async execute=>{
      const result=read&&point!=="recover"?await execute():null;
      assert.equal((await revision(peer,scope.account,"B2")).status,"ok");
      return result??execute();
    });
    const result=!read?await item.save(client):point==="list"?await page(client):point==="verify"?
      await open(client,saved.reference):await recoverEvidence(client,{...day,reference:saved.reference});
    assert.deepEqual(result,{status:"account_changed"});
    if(point==="register")assert.equal(count(db,"evidence"),0);
    if(point==="reserve")assert.equal(count(db,"attempts"),0);
    if(point==="block")assert.equal(count(db,"blocks"),0);
    if(point==="ready"||point==="recover")assert.equal(db.sql.prepare("SELECT ready FROM snapshot_attempts").get().ready,0);
  });
}

test("live account callbacks are checked even at the final response boundary",async t=>{
  const db=await active(t),a=await fixture(),{reference}=await a.save(db);
  for(const op of ["save","page","read"]){
    let account=scope.account;
    const tracked=once(db,"head",async execute=>{
      const result=await execute();
      account="B2";
      return result;
    },op==="save"?3:2);
    const opts={...a.opts,account:()=>account,reference};
    assert.deepEqual(await (op==="save"?stageEvidence(tracked,a.pack,opts):op==="page"?
      listEvidence(tracked,opts):readEvidence(tracked,opts)),{status:"account_changed"});
  }
});

for(const mutation of ["DELETE FROM snapshot_evidence WHERE seq=1","DELETE FROM snapshot_evidence WHERE seq=2",
  "DELETE FROM snapshot_evidence","UPDATE snapshot_evidence SET seq=7 WHERE seq=1",
  "UPDATE snapshot_evidence SET reference=(SELECT reference FROM snapshot_evidence WHERE seq=1) WHERE seq=2"]){
  test("out-of-band index damage invalidates continued and fresh reads: "+mutation,async t=>{
    const db=await active(t),a=await fixture(),one=await a.save(db);
    assert.equal((await publishSnapshot(db,a.ref)).status,"published");
    await (await fixture()).save(db);
    const {nextCursor}=await page(db);
    db.sql.exec(mutation);
    assert.deepEqual(await page(db),{status:"incomplete_index"});
    assert.deepEqual(await page(db,1,nextCursor),{status:"incomplete_index"});
    assert.deepEqual(await open(db,one.reference),{status:"incomplete_index"});
    assert.equal((await readOfficialSnapshot(db,day)).status,"ok");
  });
}

test("locator authentication detects substitution even without trigger evidence",async t=>{
  const db=await active(t);
  await (await fixture()).save(db);
  const second=await (await fixture()).save(db);
  db.sql.exec("DROP TRIGGER snapshot_evidence_changed; UPDATE snapshot_evidence SET reference="+
    "(SELECT reference FROM snapshot_evidence WHERE seq=1) WHERE seq=2");
  assert.deepEqual(await open(db,second.reference),{status:"corrupt"});
  assert.deepEqual(await page(db),{status:"corrupt"});
});

test("ready cannot certify a missing block, a changed manifest or a concurrent payload edit",async t=>{
  const db=await active(t),peer=db.second(),{reference}=await (await fixture()).save(db);
  const during=once(db,"verify",async execute=>{
    const r=await execute();
    peer.sql.exec("UPDATE snapshot_blocks SET payload=zeroblob(length(payload)) WHERE part=0");
    return r;
  });
  assert.deepEqual(await open(during,reference),{status:"unconfirmed"});
  for(const sql of ["","DELETE FROM snapshot_blocks WHERE part=0","UPDATE snapshot_attempts SET manifest=zeroblob(110)"]){
    db.sql.exec(sql);
    assert.deepEqual(await open(db,reference),{status:"corrupt"});
    assert.equal((await page(db)).items[0].state,"ready_unverified");
  }
});

test("price and ownership gaps survive readback without granting purchase eligibility",async t=>{
  const db=await active(t);
  const entries=[await sample({prices:[{id:id(1),deals:[deal(1)]}]}),
    await sample({library:[3],mapping:{"app/1":id(1),"app/2":id(2),"app/3":null}})];
  for(const [i,run] of entries.entries()){
    const item=await fixture(run);
    const staged=await stageEvidence(db,item.pack,{...item.opts,candidate:true});
    const result=await open(db,staged.reference);
    assert.equal(result.status,"ok");
    assert.equal(result.run.prices.coverage.missingGames,i===0?1:0);
    if(i===1)assert.deepEqual([...result.run.ownership.byGame.values()],["unknown","unknown"]);
    assert.equal(result.candidate,false);
    assert.deepEqual(result.run,run);
    assert.equal((await publishSnapshot(db,item.ref)).status,"ineligible");
    const report=compareSnapshots(result.run,[],{...expected,view:"attempt"});
    assert(report.entries.length>0&&report.entries.every(e=>e.purchaseBlocked));
  }
  assert.equal(count(db,"official"),0);
});

test("a lost tail, a hole without its trigger and a late deletion cannot masquerade as empty pages",async t=>{
  const db=await active(t),peer=db.second();
  for(let n=0;n<3;n++)await (await fixture()).save(db);
  const first=await page(db);
  const disturbed=once(db,"list",async execute=>{
    const r=await execute();
    peer.sql.exec("DELETE FROM snapshot_evidence WHERE seq=2");
    return r;
  });
  assert.deepEqual(await page(disturbed,1,first.nextCursor),{status:"incomplete_index"});
  db.sql.exec("UPDATE snapshot_evidence_days SET damaged=0");
  assert.deepEqual(await page(db,1,first.nextCursor),{status:"incomplete_index"});
  db.sql.exec("DELETE FROM snapshot_evidence_days");
  assert.deepEqual(await page(db),{status:"incomplete_index"});
});

test("acknowledged zero-row registration and refused writes leave no anonymous reservation",async t=>{
  const db=await active(t),entry=await fixture();
  const result=await entry.save(once(db,"register",async()=>({success:true,meta:{changes:0}})));
  assert.deepEqual(result,{status:"unconfirmed"});
  assert.equal(count(db,"attempts")+count(db,"evidence"),0);
  const lost=await entry.save(once(db,"register",async execute=>{
    await execute();
    return {success:false};
  }));
  assert.equal(lost.status,"ok");
  assert.equal(lost.sequence,1);
  assert.equal(count(db,"evidence"),1);
});
