import test from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {at,expected,sample} from "./helpers/snapshot-fixture.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {prepareSnapshot} from "../src/snapshot-store.mjs";
import {changeSnapshotRevision} from "../src/snapshot-publication.mjs";
import {stageEvidence,listEvidence} from "../src/snapshot-evidence.mjs";
import {snapshotHistory} from "../src/snapshot-history.mjs";
import {retentionWindow} from "../src/snapshot-retention.mjs";

const {scope,date,reportAt}=expected;
const key="X7Ab".repeat(16);
const end=Date.parse("2036-03-30T23:59:59.999+08:00");
const reserve="INSERT INTO snapshot_attempts",block="INSERT INTO snapshot_blocks",ready="SET ready=1";
const register="INSERT INTO snapshot_evidence",publish="INSERT INTO snapshot_official";
const counts=db=>db.sql.prepare(`SELECT count(*) attempts,sum(ready) ready,
  (SELECT count(*) FROM snapshot_blocks) blocks,(SELECT count(*) FROM snapshot_official) official,
  (SELECT count(*) FROM snapshot_evidence) registrations FROM snapshot_attempts`).get();

function once(db,point,intercept,n=1){
  const client=monitor(db,(sql,send)=>{
    if(!sql.includes(point)||--n!==0)return send();
    client.hit=true;
    return intercept(send);
  });
  return client;
}
async function setup(t){
  const time={ms:reportAt,day:date,account:scope.account};
  const db=snapshotDb(t,()=>time.day),peer=db.second();
  const options={...expected,key,clock:()=>time.ms,account:()=>time.account};
  const history=(target=db,overrides)=>snapshotHistory(target,{...options,...overrides});
  assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
  const run=await sample();
  async function item(){
    const attemptId=crypto.randomUUID();
    const pack=await prepareSnapshot(run,{...options,attemptId,rowBudget:1024});
    assert(pack.blocks.length>2);
    const ref={date,attemptId,envelopeId:pack.envelopeId};
    return {pack,ref,save:target=>history(target).stage(pack,ref)};
  }
  async function paused(){
    const x=await item(),client=once(db,ready,()=>{throw Error("synthetic pause");});
    const saved=await x.save(client);
    assert(client.hit&&saved.status==="ok"&&!saved.ready&&saved.reference);
    return {...x,request:{date,reference:saved.reference}};
  }
  async function change(){
    assert.equal((await changeSnapshotRevision(peer,{key,previous:scope.account,next:"B2"})).status,"ok");
    time.account="B2";
  }
  return {db,peer,time,history,options,run,item,paused,change};
}

test("labels include today and 29 earlier Beijing days, across leap days, years and month ends",async t=>{
  const {time,history}=await setup(t);
  for(const [today,first,expired] of [
    ["2036-03-29","2036-02-29","2036-02-28"],["2035-03-29","2035-02-28","2035-02-27"],
    ["2036-01-01","2035-12-03","2035-12-02"],["2036-05-01","2036-04-02","2036-04-01"]
  ]){
    time.ms=Date.parse(today+"T00:00:00+08:00");
    assert.deepEqual(retentionWindow(time.ms),{today,first});
    assert.deepEqual(await history().official({date:first}),{status:"missing"});
    assert.deepEqual(await history().list({date:expired}),{status:"expired"});
    const empty=await history().list({date:first});
    assert.deepEqual(empty,{status:"ok",coverage:"unknown",upper:0,items:[],nextCursor:null});
    assert.equal((await history().list({date:today})).status,"ok");
    time.ms--;
    assert.deepEqual(await history().list({date:today}),{status:"future"});
  }
});

test("invalid dates and clocks fail before lookup; request clocks cannot move the window",async t=>{
  const {db,history}=await setup(t);
  const client=monitor(db);
  for(const date of [null,undefined,"","2035-02-29","2036-02-30","2036-3-01","0000-01-01","2036-03-01Z"]){
    assert.deepEqual(await history(client).list({date}),{status:"invalid"});
  }
  for(const clock of [null,()=>NaN,()=>-1,()=>1.5,()=>Infinity,()=>Number.MAX_SAFE_INTEGER,()=>new Date()]){
    assert.deepEqual(await history(client,{clock}).official({date}),{status:"invalid"});
  }
  assert.deepEqual(await history(client,{clock:()=>{throw Error("private");}}).read({date}),{status:"unconfirmed"});
  assert.deepEqual(await history(client).official({date:"2036-03-02",reportAt:end,clock:()=>end}),{status:"future"});
  assert.deepEqual(await history(client).list({date:"2036-01-31",cursor:"bad",clock:()=>at-86400000}),{status:"expired"});
  assert.equal(client.stats.reads+client.stats.writes,0);
});

test("last millisecond, first expired millisecond and every real service operation",async t=>{
  const {db,peer,time,history,run,item,paused}=await setup(t);
  const svc=history(),first=await item();
  const saved=await first.save();
  assert(saved.ready);
  assert.deepEqual(await svc.publish(first.ref),{status:"published"});
  const later=await paused(),pending=await paused();
  const page=await svc.list({date,limit:1});
  const continuation={date,limit:1,cursor:page.nextCursor};
  assert(continuation.cursor);
  time.ms=end;
  time.day="2036-03-30";
  const cold=history(peer),read={date,reference:saved.reference};
  assert(isDeepStrictEqual((await cold.official({date})).run,run));
  assert.deepEqual((await cold.list(continuation)).items.map(x=>x.reference),[later.request.reference]);
  assert(isDeepStrictEqual((await cold.read(read)).run,run));
  assert.equal((await cold.read(later.request)).ready,false);
  assert.equal((await cold.recover(later.request)).ready,true);
  assert.equal((await cold.stage(later.pack,later.ref)).reference,later.request.reference);
  assert.equal((await cold.publish(first.ref)).status,"already_published");
  assert.equal((await cold.publish(later.ref)).status,"conflict");
  const before=counts(peer);
  time.ms++;
  time.day="2036-03-31";
  const client=monitor(db),expired=history(client);
  for(const op of [()=>expired.official({date}),()=>expired.list({date}),()=>expired.list(continuation),
    ()=>expired.read(read),()=>expired.recover(pending.request),()=>expired.publish(first.ref),
    ()=>expired.stage(pending.pack,{...pending.ref,reportAt:at,account:()=>scope.account,clock:()=>at})]){
    assert.deepEqual(await op(),{status:"expired"});
  }
  assert.deepEqual(counts(peer),before);
  assert.equal(client.stats.writes+client.stats.reads,0);
});

test("day rebuild invalidates protected pages and references even at the original sequences",async t=>{
  const {db,options,history,item}=await setup(t);
  const list=(cursor,limit=1)=>history().list({date,limit,cursor});
  const first=await item(),second=await item();
  const saved=await stageEvidence(db,first.pack,{...options,...first.ref});
  assert.equal((await second.save()).sequence,2);
  const raw=await listEvidence(db,{...options,limit:1});
  const {nextCursor}=await list();
  assert(nextCursor&&nextCursor!==raw.nextCursor);
  assert.deepEqual(await list(raw.nextCursor),{status:"invalid"});
  assert.deepEqual(await list(nextCursor,2),{status:"invalid"});
  assert.deepEqual(await history().list({date:"2036-02-29",limit:1,cursor:nextCursor}),{status:"invalid"});
  assert.equal((await (await item()).save()).sequence,3);
  const pinned=await list(nextCursor);
  assert.equal(pinned.upper,2);
  assert.equal(pinned.items[0].reference,saved.reference);
  assert.equal((await history().read({date,reference:saved.reference})).status,"ok");
  // Only this disposable database models a historical rebuild.
  db.sql.exec(`DELETE FROM snapshot_evidence;DELETE FROM snapshot_evidence_days;
    DELETE FROM snapshot_blocks;DELETE FROM snapshot_attempts;`);
  assert.equal((await (await item()).save()).sequence,1);
  assert.equal((await (await item()).save()).sequence,2);
  assert.deepEqual(await list(nextCursor),{status:"invalid"});
  assert.deepEqual(await history().read({date,reference:saved.reference}),{status:"invalid"});
});

for(const point of [register,reserve,block,ready]){
  test("SQL clock denies an in-flight write on day 31 at "+point,async t=>{
    const {db,peer,time,item}=await setup(t);
    const x=await item();
    time.ms=end;
    time.day="2036-03-30";
    let before;
    const client=once(db,point,send=>{
      before=counts(peer);
      time.day="2036-03-31"; // Application still reports the previous day.
      return send();
    },point===block?2:1);
    const result=await x.save(client);
    assert(client.hit);
    assert.deepEqual(result,{status:"expired"});
    assert.deepEqual(counts(peer),before);
  });
}

test("a partially staged round resumes within the window, while late recovery cannot mark it ready",async t=>{
  const {time,db,history,item,paused}=await setup(t);
  const x=await item(),p=await paused();
  const client=once(db,block,()=>{throw Error("pause");},2);
  const half=await x.save(client);
  assert.equal(half.status,"incomplete");
  const request={date,reference:half.reference};
  assert.deepEqual(await history().recover(request),{status:"incomplete"});
  time.day="2036-03-30";
  time.ms=end;
  assert.equal((await x.save()).reference,half.reference);
  assert.equal((await history().read(request)).ready,true);
  const before=counts(db);
  const late=once(db,ready,send=>{time.day="2036-03-31";return send();});
  assert.deepEqual(await history(late).recover(p.request),{status:"expired"});
  assert(late.hit);
  assert.deepEqual(counts(db),before);
});

test("final delivery rechecks the trusted day on reads, empty lists and missing historical days",async t=>{
  const {time,db,item,history}=await setup(t);
  const x=await item(),{reference}=await x.save();
  assert.equal((await history().publish(x.ref)).status,"published");
  for(const [op,point,n] of [["official","AS payload",1],["read","AS payload",1],["list","AS tail",2]]){
    for(const retained of [true,false]){
      time.ms=retained?end-86400000:end;
      const client=once(db,point,async send=>{const result=await send();time.ms++;return result;},n);
      const result=await history(client)[op]({date,reference});
      assert(client.hit);
      if(retained)assert.equal(result.status,"ok");
      else assert.deepEqual(result,{status:"expired"});
      assert.equal(client.stats.writes,0);
    }
  }
  for(const [op,point] of [["official","AS active"],["list","AS tail"]]){
    time.ms=end-86400000;
    const client=once(db,point,async send=>{const result=await send();time.ms++;return result;});
    assert.deepEqual(await history(client)[op]({date:"2036-02-29"}),{status:"expired"});
    assert(client.hit);
  }
});

test("lost official response across midnight confirms only a committed winner",async t=>{
  for(const after of [false,true]){
    const {time,db,item,history}=await setup(t);
    const x=await item();
    await x.save();
    const client=once(db,publish,async send=>{
      if(after)await send();
      time.ms=Date.parse("2036-03-02T00:00:00+08:00");
      time.day="2036-03-02";
      if(!after)return send();
      throw Error("lost reply");
    });
    const status=after?"already_published":"expired";
    assert.deepEqual(await history(client).publish(x.ref),{status});
    assert(client.hit);
    assert.deepEqual(await history().publish(x.ref),{status});
    assert.equal(counts(db).official,Number(after));
  }
});

test("retirement at write execution or final delivery discards all response data",async t=>{
  for(const point of [register,reserve,block,ready,publish,"AS payload","AS tail"]){
    const {db,item,history,change}=await setup(t),x=await item();
    const read=point.startsWith("AS ");
    if(read||point===publish)await x.save();
    if(point==="AS payload")assert.equal((await history().publish(x.ref)).status,"published");
    let before;
    const client=once(db,point,async send=>{
      const result=read?await send():null;
      await change();
      before=counts(db);
      return read?result:send();
    },point==="AS tail"?2:1);
    const svc=history(client,read?{}:{account:()=>scope.account});
    const result=point===publish?await svc.publish(x.ref):read?
      await (point==="AS tail"?svc.list({date}):svc.official({date})):await svc.stage(x.pack,x.ref);
    assert(client.hit,point);
    assert.deepEqual(result,{status:"account_changed"},point);
    assert.deepEqual(counts(db),before);
  }
});

test("midnight during a write keeps an in-window attempt but drops a late acknowledgement on day 31",async t=>{
  const {time,db,item,history}=await setup(t);
  const good=await item(),x=await item();
  time.ms=end-86400000;
  time.day="2036-03-29";
  const writer=once(db,block,send=>{
    time.ms++;
    time.day="2036-03-30";
    return send();
  });
  const goodResult=await good.save(writer);
  assert(writer.hit&&goodResult.ready);
  time.ms=end;
  const late=once(db,ready,async send=>{
    await send(); // The valid write committed before midnight.
    time.ms++;
    time.day="2036-03-31";
    throw Error("lost response");
  });
  assert.deepEqual(await x.save(late),{status:"expired"});
  assert(late.hit);
  const before=counts(db);
  assert.equal(before.ready,2);
  assert.deepEqual(await history().publish(x.ref),{status:"expired"});
  assert.deepEqual(await x.save(),{status:"expired"});
  assert.deepEqual(counts(db),before);
});

test("a lost registration reply recovers its one reference; no first historical publication",async t=>{
  const {time,db,item,history}=await setup(t);
  const x=await item();
  const lost=once(db,register,async send=>{await send();throw Error("lost reply");});
  const result=await x.save(lost);
  assert(lost.hit&&result.ready);
  assert.equal((await x.save()).reference,result.reference);
  time.ms=end;
  time.day="2036-03-30";
  assert.deepEqual(await history().publish({...x.ref,reportAt,clock:()=>reportAt}),{status:"expired"});
  assert.equal(counts(db).registrations,1);
  assert.equal(counts(db).official,0);
});

test("the SQL date and active revision guard a resumed attempt and its acknowledgement independently",async t=>{
  const {time,db,history,paused,change}=await setup(t);
  const p=await paused();
  const before=counts(db);
  time.day=null;
  assert.deepEqual(await history().recover(p.request),{status:"unconfirmed"});
  time.day="2036-02-29";
  assert.deepEqual(await history().recover(p.request),{status:"future"});
  time.day=date;
  const writer=once(db,ready,async send=>{await change();return send();});
  assert.deepEqual(await history(writer,{account:()=>scope.account}).recover(p.request),{status:"account_changed"});
  assert(writer.hit);
  assert.deepEqual(counts(db),before);
});

test("clock failure in the last page query and live retirement at delivery never leak a cursor",async t=>{
  const {time,db,history,item,change}=await setup(t);
  for(let i=0;i<2;i++)assert.equal((await (await item()).save()).status,"ok");
  for(const fault of ["clock","account"]){
    const client=once(db,"AS tail",async send=>{
      const result=await send();
      if(fault==="clock")time.ms=NaN;
      else await change();
      return result;
    },2);
    time.ms=reportAt;
    assert.deepEqual(await history(client).list({date,limit:1}),{status:fault==="clock"?"invalid":"account_changed"});
    assert(client.hit);
    assert.equal(client.stats.writes,0);
  }
});
