// Run separately. The application code here runs in Node against two
// independent bindings backed by the same persistent local D1 database.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {Miniflare} from "miniflare";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {prepareSnapshot,stageSnapshot} from "../../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../../src/snapshot-publication.mjs";
import {stageEvidence,listEvidence,readEvidence,recoverEvidence} from "../../src/snapshot-evidence.mjs";
import {monitor} from "../helpers/snapshot-monitor.mjs";
import {expected,sample} from "../helpers/snapshot-fixture.mjs";
import {longSample} from "../helpers/snapshot-long.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";
import {snapshotHistory} from "../../src/snapshot-history.mjs";
import {previewSnapshotRetention} from "../../src/snapshot-preview.mjs";

const {scope}=expected,key="X7Ab".repeat(16),reportAt=Date.now();
const date=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(reportAt);
const day={scope,date,key,account:()=>scope.account,clock:()=>reportAt};
const observed=async db=>(await db.prepare("SELECT date('now','+8 hours') d").first()).d;
const page=(db,cursor)=>listEvidence(db,{...day,cursor,limit:1});
const open=(db,reference)=>readEvidence(db,{...day,reference});
const rss=()=>process.resourceUsage().maxRSS;
const start=()=>performance.now();
const ms=t=>Math.round(performance.now()-t);

async function entry(run,attemptId=crypto.randomUUID(),rowBudget=1024){
  const options={...day,reportAt,attemptId,rowBudget};
  const pack=await prepareSnapshot(run,options);
  return {pack,ref:{...options,envelopeId:pack.envelopeId},stage:db=>stageEvidence(db,pack,options)};
}

async function clients(dir,action){
  const d1Databases={ROUNDS:"local-rounds",LONG:"local-long",GUARDS:"local-guards",HISTORY:"local-history"};
  const mf=new Miniflare({cf:false,d1Persist:dir,workers:["first","second"].map(name=>({
    name,script:"export default {}",modules:true,d1Databases
  }))});
  async function pair(name,create=false){
    const a=await mf.getD1Database(name,"first"),b=await mf.getD1Database(name,"second");
    if(create){
      await installSchema(a);
      assert.equal((await changeSnapshotRevision(a,{key,previous:null,next:day.account()})).status,"ok");
    }
    return [a,b];
  }
  try{await action(pair);}
  finally{await mf.dispose();}
}

async function race(a,b){
  const run=await sample({now:reportAt,wishes:[2],waitlist:[]});
  for(const mode of ["same","different","conflict"]){
    const first=await entry(run),second=mode==="same"?first:
      await entry(run,mode==="conflict"?first.ref.attemptId:undefined);
    const before=(await page(b)).upper;
    const results=await Promise.all([first.stage(a),second.stage(b)]);
    const expected=mode==="conflict"?["conflict","ok"]:["ok","ok"];
    assert.deepEqual(results.map(r=>r.status).sort(),expected);
    assert.equal((await page(a)).upper,before+(mode==="different"?2:1));
    if(mode==="same")assert.equal(results[0].reference,results[1].reference);
    for(const r of results.filter(r=>r.status==="ok"))
      assert(isDeepStrictEqual((await open(b,r.reference)).run,run));
  }
}

async function partial(a,b){
  const run=await sample({now:reportAt,wishes:[2],waitlist:[]}),item=await entry(run);
  let count=0;
  const writer=monitor(a,async(sql,execute)=>{
    if(sql.includes("INSERT INTO snapshot_blocks")&&++count===2)throw Error("paused");
    const result=await execute();
    if(sql.includes("INSERT INTO snapshot_evidence"))throw Error("lost registration reply");
    return result;
  });
  assert.equal((await item.stage(writer)).status,"incomplete");
  const first=await page(b);
  assert.equal(first.items[0].state,"staging");
  const later=await (await entry(run)).stage(a);
  const retry=await item.stage(b);
  assert.equal(retry.reference,first.items[0].reference);
  assert.equal((await open(a,retry.reference)).ready,true);
  const second=await page(a,first.nextCursor);
  assert.equal(second.upper,first.upper);
  assert.equal(second.items[0].sequence,first.upper-1);
  assert.equal((await page(b)).upper,later.sequence);
  const paused=monitor(a,(sql,execute)=>{
    if(sql.includes("SET ready=1"))throw Error("interruption");
    return execute();
  });
  assert.equal((await (await entry(run)).stage(paused)).ready,false);
}

async function resumeAndSwitch(a,b){
  const first=await page(b),{reference}=first.items[0];
  const reader=monitor(a);
  assert.equal((await open(reader,reference)).ready,false);
  assert.equal(reader.stats.writes,0);
  assert.equal((await recoverEvidence(b,{...day,reference})).ready,true);
  assert.equal((await open(a,reference)).ready,true);
  let changed=false;
  const concurrent=monitor(a,async(sql,execute)=>{
    const reply=await execute();
    if(!changed&&sql.includes("AS payload")){
      changed=true;
      assert.equal((await changeSnapshotRevision(b,{key,previous:scope.account,next:"B2"})).status,"ok");
    }
    return reply;
  });
  assert.deepEqual(await open(concurrent,reference),{status:"account_changed"});
  assert(changed);
  assert.deepEqual(await page(a,first.nextCursor),{status:"account_changed"});
}

async function writeLarge(t,a,b){
  const run=await longSample(reportAt),bytes=Buffer.byteLength(encodeSnapshot(run));
  const item=await entry(run,undefined,524288);
  assert.equal(date,await observed(a));
  let registration;
  const writer=monitor(a,(sql,execute)=>{
    if(sql.includes("INSERT INTO snapshot_attempts"))registration={...writer.stats};
    return execute();
  });
  const begin=start();
  const result=await item.stage(writer);
  const stage={...writer.stats,ms:ms(begin),peakKiB:rss()};
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,true);
  assert.equal(item.pack.blocks.length,7);
  assert.deepEqual([registration.reads,registration.writes],[3,1]);
  assert.deepEqual([stage.reads,stage.writes,stage.maxBlob],[13,10,524032]);
  const publisher=monitor(b),claim=start();
  assert.equal((await publishSnapshot(publisher,item.ref)).status,"published");
  const publish={...publisher.stats,ms:ms(claim),peakKiB:rss()};
  assert.deepEqual([publish.reads,publish.writes],[21,1]);
  t.diagnostic("D1 evidence write "+JSON.stringify({date,bytes,registration,stage,publish}));
}

async function coldLarge(t,a,b){
  const reader=monitor(a),begin=start();
  const first=await page(reader);
  const list={...reader.stats,ms:ms(begin),peakKiB:rss(),bytes:Buffer.byteLength(JSON.stringify(first))};
  assert.deepEqual([list.reads,list.writes],[3,0]);
  assert(list.maxBlob<=284);
  assert.equal(first.items.length,1);
  const round=monitor(b),since=start();
  const result=await open(round,first.items[0].reference);
  const read={...round.stats,ms:ms(since),peakKiB:rss()};
  assert.equal(result.status,"ok");
  assert.deepEqual([read.reads,read.writes,read.maxBlob],[12,0,524032]);
  assert.deepEqual([result.run.prices.games.length,result.run.prices.coverage.validOffers],[930,4180]);
  assert(isDeepStrictEqual(result.run,await longSample(reportAt)));
  assert(isDeepStrictEqual(result.run,(await readOfficialSnapshot(a,day)).run));
  const plan=(await a.prepare("EXPLAIN QUERY PLAN SELECT * FROM snapshot_inventory WHERE scope=? "+
    "AND archive_day=? AND seq<=? ORDER BY seq DESC LIMIT ?").bind("a".repeat(64),date,1,1).all()).results;
  assert(plan.some(p=>p.detail.includes("SEARCH e USING PRIMARY KEY")));
  assert(!plan.some(p=>p.detail.includes("TEMP B-TREE")));
  const costs=[];
  const preview=monitor(b,async(_sql,execute)=>{
    const result=await execute();
    costs.push({read:result.meta.rows_read,written:result.meta.rows_written});
    return result;
  });
  const report=await previewSnapshotRetention(preview,day);
  assert.equal(report.status,"ok");
  const {packages,blocks,packageBytes,official,evidence}=report.totals.retained;
  assert.deepEqual([packages,blocks,packageBytes,official,evidence],[1,7,3145776,1,1]);
  assert.deepEqual([preview.stats.reads,preview.stats.writes,preview.stats.maxBlob],[3,0,0]);
  t.diagnostic("D1 history preview "+JSON.stringify({costs,bytes:Buffer.byteLength(JSON.stringify(report))}));
  t.diagnostic("D1 evidence cold "+JSON.stringify({date:await observed(a),list,read,plan:plan.map(p=>p.detail)}));
}

test("local D1 round evidence",{timeout:240000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"gs-evidence-"));
  try{
    await clients(dir,async pair=>{
      const [a,b]=await pair("ROUNDS",true);
      await t.test("same, conflicting and independent packages compete",()=>race(a,b));
      await t.test("pending transitions and appends between pages",()=>partial(a,b));
      const guards=await pair("GUARDS",true);
      await t.test("pending metadata changes are rejected during staging, reads and recovery",
        ()=>immutable(...guards));
      await t.test("a legacy writer cannot outlive its registered revision",()=>retired(...guards));
      const history=await pair("HISTORY",true);
      await t.test("retained history and a read-only inventory share a local D1 across clients",
        ()=>retention(...history));
      const large=await pair("LONG",true);
      await t.test("register and publish 930 games",sub=>writeLarge(sub,...large));
    });
    await clients(dir,async pair=>{
      const [a,b]=await pair("ROUNDS"),large=await pair("LONG");
      await t.test("cold verification, explicit recovery and a late account switch",()=>resumeAndSwitch(a,b));
      await t.test("cold listing and exact read without prior IDs",sub=>coldLarge(sub,...large));
    });
  }finally{await rm(dir,{recursive:true,force:true});}
});

async function immutable(a,b){
  const run=await sample({now:reportAt,wishes:[2],waitlist:[]}),item=await entry(run);
  const deny=async change=>{
    await assert.rejects(b.prepare("UPDATE snapshot_attempts SET "+change+" WHERE ready=0 AND envelope=?")
      .bind(item.pack.envelopeId).run(),/Immutable snapshot metadata/);
  };
  // Accumulate the outcome outside the application error boundary.
  const rejected=[];
  function during(point,change,pause=false){
    let injected=false;
    return monitor(a,async(sql,execute)=>{
      if(!injected&&sql.includes(point)){
        injected=true;
        await deny(change);
        rejected.push(change);
        if(pause)throw Error("paused");
      }
      return execute();
    });
  }
  const update="SET ready=1";
  const saved=await item.stage(during(update,"manifest=zeroblob(110),ready=1",true));
  assert.equal(saved.ready,false);
  const reader=during("AS payload","parts=parts+1");
  const read=await open(reader,saved.reference);
  assert.equal(reader.stats.writes,0);
  assert(isDeepStrictEqual(read.run,run));
  const resumed=await recoverEvidence(during(update,"archive_day='2036-02-29'"),{...day,reference:saved.reference});
  assert.equal(resumed.ready,true);
  assert.equal(rejected.length,3);
  assert.equal((await b.prepare("SELECT edits FROM snapshot_revisions").first()).edits,0);
}

async function retired(a,b){
  const run=await sample({now:reportAt,wishes:[2],waitlist:[]});
  const items=[];
  for(const stop of ["INSERT INTO snapshot_attempts","INSERT INTO snapshot_blocks","SET ready=1"]){
    const item=await entry(run);
    let hits=0;
    const paused=monitor(a,(sql,execute)=>{
      if(sql.includes(stop)&&++hits===(stop.includes("blocks")?2:1))throw Error("paused");
      return execute();
    });
    const saved=await item.stage(paused);
    assert(saved.reference&&!saved.ready);
    items.push(item);
  }
  const counts=async()=>b.prepare(`SELECT count(*) attempts,sum(ready) ready,
    (SELECT count(*) FROM snapshot_blocks) blocks,(SELECT count(*) FROM snapshot_official) winners
    FROM snapshot_attempts`).first();
  let n=0,before;
  const writer=monitor(a,async(sql,execute)=>{
    if(sql.includes("INSERT INTO snapshot_blocks")&&++n===2){
      const changed=await changeSnapshotRevision(b,{key,previous:scope.account,next:"B2"});
      if(changed.status==="ok")before=await counts();
    }
    return execute();
  });
  const legacy=(db,item)=>stageSnapshot(db,item.pack,item.ref);
  assert.deepEqual(await legacy(writer,items[1]),{status:"write_failed"});
  assert(before);
  assert.deepEqual(await counts(),before);
  for(const item of items){
    assert.deepEqual(await legacy(a,item),{status:"write_failed"});
    assert.deepEqual(await counts(),before);
  }
  assert.deepEqual(await page(a),{status:"account_changed"});
}

async function retention(a,b){
  const first=snapshotHistory(a,day),second=snapshotHistory(b,day);
  const run=await sample({now:reportAt}),x=await entry(run),other=await entry(run);
  assert.equal((await first.stage(x.pack,x.ref)).ready,true);
  assert.equal((await second.publish(x.ref)).status,"published");
  const stop=monitor(a,(sql,execute)=>{
    if(sql.includes("SET ready=1"))throw Error("interrupted");
    return execute();
  });
  const saved=await snapshotHistory(stop,day).stage(other.pack,other.ref);
  assert.equal(saved.ready,false);
  const page=await second.list({date,limit:1});
  assert.equal(page.items[0].reference,saved.reference);
  const reader=monitor(b);
  const initial=await previewSnapshotRetention(reader,day,{limit:1});
  assert.equal(initial.status,"ok");
  assert(initial.nextCursor);
  assert.equal((await second.recover({date,reference:saved.reference})).ready,true);
  assert.deepEqual(await previewSnapshotRetention(reader,day,{limit:1,cursor:initial.nextCursor}),
    {status:"restart_required"});
  const next=await first.list({date,limit:1,cursor:page.nextCursor});
  assert.equal(next.items[0].sequence,1);
  assert(isDeepStrictEqual((await second.read({date,reference:next.items[0].reference})).run,run));
  assert(isDeepStrictEqual((await second.official({date})).run,run));
  const later={...day,clock:()=>reportAt+30*86400000};
  const expired=snapshotHistory(reader,later);
  assert.deepEqual(await expired.list({date,limit:1,cursor:page.nextCursor}),{status:"expired"});
  assert.deepEqual(await expired.recover({date,reference:saved.reference}),{status:"expired"});
  const report=await previewSnapshotRetention(reader,later);
  const {official,evidence,packages,blocks}=report.totals.expired;
  assert.deepEqual([official,evidence,packages,blocks],[1,2,2,x.pack.blocks.length+other.pack.blocks.length]);
  assert.equal(reader.stats.writes,0);

  // A stale JS clock must not authorize a 31st-day write on actual D1.
  const then=reportAt-30*86400000;
  const old={...day,date:new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(then),
    reportAt:then,clock:()=>then,attemptId:crypto.randomUUID()};
  const pack=await prepareSnapshot(await sample({now:then}),old);
  assert.deepEqual(await snapshotHistory(a,old).stage(pack,old),{status:"expired"});
  assert.equal((await b.prepare("SELECT count(*) n FROM snapshot_evidence").first()).n,2);
}
