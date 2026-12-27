import test from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "../src/snapshot-publication.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {at,deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";

const key="T4x9".repeat(16),hour=3600000,yesterday="2036-02-29";
const account=()=>expected.scope.account;
const day=(date=expected.date,now=expected.reportAt)=>({key,scope:expected.scope,date,account,clock:()=>now});
const submit=(db,ref,target=day())=>publishSnapshot(db,{...target,...ref});
const options=(date=expected.date)=>({...expected,key,account,date,attemptId:crypto.randomUUID(),rowBudget:1024});

async function status(promise,expectedStatus){
  const result=await promise;
  assert.equal(result.status,expectedStatus);
  assert(!Object.hasOwn(result,"run"));
}

async function activeDb(t,beijingDay=()=>expected.date){
  const db=snapshotDb(t,beijingDay);
  await status(changeSnapshotRevision(db,{key,previous:null,next:account()}),"ok");
  return db;
}

async function stage(db,run,eligible=true,date=expected.date){
  const opts=options(date),pack=await prepareSnapshot(run,opts);
  const saved=await stageSnapshot(db,pack,opts);
  assert.equal(saved.status,"ok");
  assert.equal(saved.candidate,eligible);
  return {attemptId:opts.attemptId,envelopeId:pack.envelopeId};
}

// Daily readers receive no attempt identity, ciphertext or business summary.
async function official(db,original,target=day()){
  const result=await readOfficialSnapshot(db,target);
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,true);
  assert(isDeepStrictEqual(result.run,original));
}

async function evidence(db,ref,original,eligible=true){
  const result=await readSnapshot(db,{...expected,key,account,...ref});
  assert.equal(result.status,"ok");
  assert.equal(result.candidate,eligible);
  assert(isDeepStrictEqual(result.run,original));
  return result.run;
}

test("neither an absent attempt nor a partially staged package can claim a day",async t=>{
  const db=await activeDb(t),peer=db.second(),run=await sample(),opts=options();
  const pack=await prepareSnapshot(run,opts),ref={attemptId:opts.attemptId,envelopeId:pack.envelopeId};
  assert(pack.blocks.length>1);
  await status(submit(peer,ref),"not_ready");
  let inserts=0;
  const interrupted={prepare(sql){
    if(/INSERT INTO snapshot_blocks/i.test(sql)&&++inserts===2)throw Error("interrupted");
    return db.prepare(sql);
  }};
  await status(stageSnapshot(interrupted,pack,opts),"write_failed");
  await status(submit(peer,{...ref,ready:true,candidate:true,run}),"not_ready");
  await status(readOfficialSnapshot(peer,day()),"missing");
  assert.equal((await stageSnapshot(db,pack,opts)).status,"ok");
  await status(submit(peer,ref),"published");
  await official(db,run);
});

test("ready diagnostics cannot borrow another staged result or trust caller eligibility",async t=>{
  const db=await activeDb(t),peer=db.second(),valid=await sample(),good=await stage(db,valid);
  const failures=[
    {prices:[{id:id(1),deals:[deal(1)]}]},
    {collection:new Response("[]",{status:206})},
    {mapping:new Response(null,{status:500})},
    {prices:new Response(null,{status:429,headers:{"Retry-After":"45"}})},
    {prices:{restartRequired:true}}
  ];
  for(const input of failures){
    const run=await sample(input),ref=await stage(db,run,false);
    await status(submit(peer,{...ref,run:valid,ready:1,candidate:true,prices:valid.prices}),"ineligible");
    await status(readOfficialSnapshot(db,day()),"missing");
    await evidence(peer,ref,run,false);
  }
  await status(submit(db,{...good,ready:0,candidate:false,run:null}),"published");
  await official(peer,valid);
});

test("a complete empty collection has a daily record distinguishable from a missing one",async t=>{
  const db=await activeDb(t),empty=await sample({wishes:[],waitlist:[]});
  const ref=await stage(db,empty);
  await status(readOfficialSnapshot(db,day()),"missing");
  await status(submit(db,ref),"published");
  await official(db.second(),empty);
  await status(readOfficialSnapshot(db,day(yesterday)),"missing");
});

test("the publication clock must reach collection finish even if staging already saw a later report",async t=>{
  const db=await activeDb(t),finish=at+1000,run=await sample({finish}),ref=await stage(db,run);
  await status(submit(db,{...ref,reportAt:expected.reportAt,candidate:true},day(expected.date,finish-1)),"ineligible");
  await status(readOfficialSnapshot(db,day()),"missing");
  await status(submit(db,ref,day(expected.date,finish)),"published");
  await official(db.second(),run);
});

test("a backward clock step during block verification cannot reserve the day before collection finish",async t=>{
  const db=await activeDb(t),finish=at+1000,run=await sample({finish}),ref=await stage(db,run);
  let instant=expected.reportAt;
  const duringRead={prepare(sql){
    if(/AS payload/i.test(sql))instant=finish-1;
    return db.prepare(sql);
  }};
  await status(submit(duringRead,ref,{...day(),clock:()=>instant}),"ineligible");
  await status(readOfficialSnapshot(db,day()),"missing");
  await status(submit(db,ref),"published");
  await official(db.second(),run);
});

test("Beijing midnight rules out a first publication of yesterday or a collection spanning both days",async t=>{
  const db=await activeDb(t),midnight=Date.parse("2036-03-01T00:00:00+08:00");
  const prior=await stage(db,await sample({now:midnight-1}),true,yesterday);
  const crossed=await stage(db,await sample({now:midnight-1,finish:midnight}),false,yesterday);
  await status(submit(db,crossed,day(yesterday,midnight-1)),"ineligible");
  for(const ref of [prior,crossed])await status(submit(db,ref,day(yesterday,midnight)),"expired");
  await status(readOfficialSnapshot(db,day(yesterday)),"missing");
  const today=await sample({now:midnight}),ref=await stage(db,today);
  await status(submit(db,ref,day(expected.date,midnight)),"published");
  await official(db.second(),today);
});

test("confirming an already published reference survives a day change and preserves both daily records",async t=>{
  let todayInDb=yesterday;
  const db=await activeDb(t,()=>todayInDb),peer=db.second(),prior=await sample({now:at-24*hour});
  const ref=await stage(db,prior,true,yesterday);
  await status(submit(db,ref,day(yesterday,at-24*hour)),"published");
  todayInDb=expected.date;
  await status(submit(peer,ref,day(yesterday)),"already_published");
  const today=await sample();
  await status(submit(peer,await stage(db,today)),"published");
  await official(db,prior,day(yesterday));
  await official(peer,today);
});

const quote=(now,...deals)=>sample({now,wishes:[1],waitlist:[],prices:[{id:id(1),deals}]});

test("publication order wins over an earlier finish, a simultaneous sample, a cheaper rerun and a failure",async t=>{
  const db=await activeDb(t),peer=db.second(),winner=await quote(at-hour,deal(1,40));
  const first=await stage(db,winner);
  await status(submit(peer,first),"published");
  const late=[await quote(at-2*hour,deal(1,30)),await quote(at-hour,deal(1,35)),
    await quote(at,deal(1,25)),await sample({prices:new Response(null,{status:500})})];
  for(const run of late){
    const eligible=run.status==="complete",ref=await stage(peer,run,eligible);
    await status(submit(db,ref),"conflict");
    await official(peer,winner);
    await evidence(db,ref,run,eligible);
  }
  await status(submit(db,first),"already_published");
});

for(const same of [true,false]){
  test("two clients racing "+(same?"one reference":"different references")+" agree on the committed winner",async t=>{
    const db=await activeDb(t),peer=db.second(),runs=[await quote(at,deal(1,40)),await quote(at,deal(1,25))];
    const a=await stage(db,runs[0]),b=same?a:await stage(peer,runs[1]);
    const results=await Promise.all([submit(db,a),submit(peer,b)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[same?"already_published":"conflict","published"]);
    const winner=same?0:results.findIndex(r=>r.status==="published");
    await official(db,runs[winner]);
    await official(peer,runs[winner]);
    await status(submit(peer,[a,b][winner]),"already_published");
  });
}

test("the daily reference leaves the middle renewal evidence independently readable in either order",async t=>{
  let todayInDb=yesterday;
  const db=await activeDb(t,()=>todayInDb),peer=db.second();
  const thin=(amount,extra={})=>deal(1,amount,{productId:"standard",renewal:"month",...extra});
  const prior=await quote(at-24*hour,thin(40)),first=await quote(at-2*hour,thin(40));
  const middle=await quote(at-hour,...[30,35,38].map((amount,i)=>thin(40+i,
    {renewal:{period:"month",price:{amount,currency:"CNY"}}})));
  const last=await quote(at,thin(25,{expiry:new Date(expected.reportAt+hour).toISOString()}));
  await status(submit(db,await stage(db,prior,true,yesterday),day(yesterday,at-24*hour)),"published");
  todayInDb=expected.date;
  const runs=[first,middle,last],refs=[];
  for(const [i,run] of runs.entries()){
    refs.push(await stage(peer,run));
    await status(submit(db,refs[i],day(expected.date,at-(2-i)*hour)),i?"conflict":"published");
  }
  for(const order of [[0,1,2],[2,1,0]]){
    for(const i of order){
      const run=await evidence(peer,refs[i],runs[i]);
      if(i===1){
        const amounts=run.prices.games[0].offers.map(o=>o.renewal.priceMinor).sort((a,b)=>a-b);
        assert(isDeepStrictEqual(amounts,[3000,3500,3800]));
      }
    }
    await official(peer,prior,day(yesterday));
    await official(db,first);
  }
});
