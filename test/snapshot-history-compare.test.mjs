import test from "node:test";
import assert from "node:assert/strict";
import {at,expected} from "./helpers/snapshot-fixture.mjs";
import {hour,day,atDate,plan,offer,plans,capture,series} from "./helpers/snapshot-series.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {compareSnapshotHistory} from "../src/snapshot-history-compare.mjs";
import {changeSnapshotRevision} from "../src/snapshot-publication.mjs";

const {date,reportAt}=expected,expiry=new Date(reportAt+hour).toISOString();
const previous=await capture(at-day,[offer(40)]),first=await capture(at-2*hour,[offer(40)]);
const middle=await capture(at-hour,plans),current=await capture(at,[offer(25,{expiry})]);
const plain=(...history)=>compareSnapshots(current,history,{reportAt});
function veto(report){
  const {entries:[e],games:[g],counts:c}=report;
  assert.deepEqual([e.reason,e.deltaMinor,e.labels,e.reminder,e.purchaseBlocked,e.alternative],
    ["terms_unknown",null,[],null,true,null]);
  assert.deepEqual([g.lowest.deltaMinor,g.applicableLowest.currentMinor,c.priceDrops,c.expiring24,c.changedGames],
    [null,null,0,0,0]);
}
function drop(report){
  const {entries:[e]}=report;
  assert.deepEqual([e.deltaMinor,e.reminder,e.purchaseBlocked,report.counts.priceDrops],[-1500,"24h",false,1]);
}

test("sparse monthly observations cannot hide intervening verified renewal amounts",()=>{
  const result=plain(previous,first,middle);
  veto(result);
  assert.equal(result.official.observedAt,first.prices.observedAt);
  assert.equal(result.baseline.observedAt,previous.prices.observedAt);
  for(const input of [[middle,first,previous],[previous,middle,first,middle],[first,previous,middle,first]])
    assert.deepEqual(plain(...input),result);
  const official=compareSnapshots(current,[previous,middle,first],{reportAt,view:"official"});
  assert.deepEqual([official.entries[0].deltaMinor,official.entries[0].unchangedDays],[0,2]);
});

test("same-day price oscillations never become the previous price or extra days",async()=>{
  const attempts=await Promise.all([10,42,25,40].map((p,i)=>capture(at-(i+1)*60000,[offer(p)])));
  drop(plain(first,...attempts,previous));
  const equal=await capture(at,[offer(40)]);
  assert.equal(compareSnapshots(equal,[previous,first,...attempts],{reportAt}).entries[0].unchangedDays,2);
  const missing=plain(first,...attempts);
  assert.deepEqual([missing.baseline,missing.counts.priceDrops,missing.entries[0].deltaMinor],[null,0,null]);
});

test("inactive, incomplete, unrelated, later and overlapping rounds cannot lend terms",async()=>{
  const foreign=structuredClone(middle);
  foreign.scope.account="foreign";
  const incomplete=await capture(at-hour,plans,at-hour+100,{wishes:[1,2]});
  const expired=await capture(at-hour,plans.map(o=>({...o,expiry:new Date(at-hour).toISOString()})));
  const other=await capture(at-hour,plans.map(o=>({...o,productId:"other"})));
  const shop=await capture(at-hour,plans.map(o=>({...o,shop:{id:2}})));
  for(const ignored of [foreign,incomplete,expired,other,shop,await capture(at+1,plans),
    await capture(at-hour,plans,at+100),await capture(at,plans,at+99)]){
    drop(plain(previous,first,ignored));
  }
});

test("a credible exact variant within the same round wins, across rounds a later gap still vetoes",async()=>{
  const exact=await capture(at-5000,[...plans,offer(32)]);
  drop(plain(previous,first,exact));
  veto(plain(previous,first,middle,exact));
  const complete=await capture(at,[offer(25,{renewal:plan(35),expiry})]);
  const baseline=await capture(at-day,[offer(40,{renewal:plan(35)})]);
  drop(compareSnapshots(complete,[middle,baseline],{reportAt}));
});

test("identity and mapping losses take deterministic precedence over a terms gap",async()=>{
  const identity=await capture(at-5000,[offer(32,{productId:null})]);
  const remap=await capture(at-6000,[offer(32)],at-5900,{
    mapping:{"app/1":"ab000000-0000-4000-8000-000000000002"},
    prices:[{id:"ab000000-0000-4000-8000-000000000002",deals:[offer(32)]}]
  });
  for(const [extra,reason] of [[[identity],"identity_unknown"],[[identity,remap],"mapping_changed"]]){
    const result=plain(first,previous,middle,...extra);
    assert.equal(result.entries[0].reason,reason);
    assert.deepEqual(plain(...extra.toReversed(),middle,previous,first),result);
  }
});

test("incompatible same-time middle samples do not elect an arbitrary winner",async()=>{
  const conflict=await capture(at-hour,[offer(33)]);
  const r=plain(first,previous,middle,conflict);
  assert.deepEqual([r.mode,r.entries[0].deltaMinor,r.entries[0].reminder,r.entries[0].purchaseBlocked],
    ["ambiguous_day",null,null,true]);
  assert.deepEqual(plain(conflict,middle,first,previous),r);
});

async function setup(t,{gap=1,yesterday=true,today=true}={}){
  let sqlDay=atDate(at-gap*day);
  const db=snapshotDb(t,()=>sqlDay);
  const s=await series(db,reportAt-gap*day);
  if(yesterday)await s.add(await capture(at-gap*day,[offer(40)]),true);
  sqlDay=date;
  s.state.time=reportAt;
  const winner=await s.add(first,today);
  const client=db.second();
  const compare=(options={},conn=client)=>compareSnapshotHistory(conn,s.authority,{date,view:"latest",...options});
  return {...s,db,client,winner,compare,midnight:()=>{sqlDay=atDate(at+day);}};
}

test("cold pagination follows every reference, never the order of registration",async t=>{
  for(const order of [[current,middle],[middle,current]]){
    const s=await setup(t),writer=s.db.sql;
    for(const run of order)await s.add(run);
    const reads=monitor(s.client);
    const one=await s.compare({limit:1},reads);
    assert.deepEqual([one.status,one.verifiedRounds,one.coverage,reads.stats.writes],["ok",3,"unknown",0]);
    veto(one.report);
    assert.deepEqual(await s.compare({limit:2}),one);
    assert.equal((await s.compare({view:"official"})).report.entries[0].deltaMinor,0);
    assert.equal(writer.prepare("SELECT count(*) n FROM snapshot_official").get().n,2);
  }
});

test("an earlier late arrival cannot replace the published winner, even for streaks",async t=>{
  const s=await setup(t);
  await s.add(await capture(at-3*hour,[offer(10)]));
  const reference=await s.add(current);
  const result=await s.compare({reference,limit:1});
  drop(result.report);
  assert.equal(result.report.official.observedAt,first.prices.observedAt);
  const official=await s.compare({view:"official"});
  assert.deepEqual([official.report.entries[0].offer.priceMinor,official.report.entries[0].unchangedDays],[4000,2]);
  assert.deepEqual(await s.compare({reference:s.winner}),{status:"stale"});
});

test("only the requested prior publication can authorize a delta, including a calendar gap",async t=>{
  for(const field of ["yesterday","today"]){
    const s=await setup(t,{[field]:false});
    await s.add(current);
    assert.deepEqual(await s.compare(),{status:"missing"});
  }
  const s=await setup(t,{gap:2});
  await s.add(current);
  assert.deepEqual(await s.compare(),{status:"missing"});
  const {report:r}=await s.compare({baselineDate:atDate(at-2*day)});
  assert.deepEqual([r.mode,r.baseline.daysApart,r.entries[0].labels,r.counts.priceDrops],["gap",2,["observed_lower"],0]);
  assert.deepEqual(await s.compare({baselineDate:atDate(at-30*day)}),{status:"expired"});
});

test("a resume cursor, a fabricated reference or an invalid date cannot trim the history",async t=>{
  const s=await setup(t);
  await s.add(current);
  const {nextCursor}=await s.history.list({date,limit:1});
  assert(nextCursor);
  for(const args of [{cursor:nextCursor},{cursor:nextCursor+"x"},{reference:nextCursor},{reference:"bad"},
    {limit:0},{limit:21},{baselineDate:date},{date:"2036-02-30"},{baselineDate:"2035-02-29"}])
    assert.deepEqual(await s.compare(args),{status:"invalid"});
});

test("an unreadable, incomplete or unconfirmed middle round never yields a partial report",async t=>{
  for(const [pattern,status] of [[/INSERT INTO snapshot_attempts/,"partial"],[/INSERT INTO snapshot_blocks/,"partial"],
    [/UPDATE snapshot_attempts/,"unconfirmed"]]){
    const s=await setup(t);
    const lost=monitor(s.db,(sql,send)=>{if(pattern.test(sql))throw Error("offline");return send();});
    const staged=await s.stage(middle,lost);
    assert.notEqual(staged.ready,true);
    await s.add(current);
    const reads=monitor(s.client);
    assert.deepEqual(await s.compare({limit:1},reads),{status});
    assert.equal(reads.stats.writes,0);
    assert.equal((await s.history.stage(staged.pack,staged.request)).status,"ok");
    veto((await s.compare()).report);
  }
});

test("a diagnostic or corrupt registration never grants a price comparison",async t=>{
  const s=await setup(t);
  await s.add(current);
  await s.add(await capture(at-hour,plans,at-hour+100,{wishes:[1,2]}));
  assert.deepEqual(await s.compare(),{status:"partial"});
  const a=await setup(t);
  await a.add(current);
  a.db.sql.exec("UPDATE snapshot_official SET reference=zeroblob(length(reference)) WHERE archive_day<'2036-03-01'");
  assert.deepEqual(await a.compare(),{status:"conflict"});
  const b=await setup(t);
  await b.add(current);
  b.db.sql.exec("DELETE FROM snapshot_evidence WHERE seq=2");
  assert.deepEqual(await b.compare(),{status:"partial"});
});

test("contradictory and overlapping latest observations never resolve by registration order",async t=>{
  for(const conflict of [await capture(at,[offer(11)]),await capture(at-100,plans,at+101)]){
    const s=await setup(t);
    await s.add(current);
    await s.add(conflict);
    assert.deepEqual(await s.compare({limit:1}),{status:"conflict"});
  }
});

test("new evidence outside the cursor bound invalidates the whole result",async t=>{
  const s=await setup(t);
  await s.add(current);
  let changed=false;
  const race=monitor(s.client,async(sql,send)=>{
    const result=await send();
    if(!changed&&sql.includes("ORDER BY seq DESC LIMIT ?")){
      changed=true;
      await s.add(middle);
    }
    return result;
  });
  assert.deepEqual(await s.compare({limit:1},race),{status:"unconfirmed"});
  assert(changed);
  veto((await s.compare()).report);
});

test("read failures, account changes, time reversal and either midnight fence return no data",async t=>{
  for(const [action,status] of [
    [s=>{s.state.active="other";},"account_changed"],
    [s=>changeSnapshotRevision(s.db,{key:s.authority.key,previous:expected.scope.account,next:"other"}),"account_changed"],
    [s=>{s.state.time+=day;},"stale"],[s=>{s.state.time--;},"unconfirmed"],
    [s=>s.midnight(),"unconfirmed"],[()=>{throw Error("offline");},"unconfirmed"]
  ]){
    const s=await setup(t);
    await s.add(current);
    let done=false;
    const race=monitor(s.client,async(sql,send)=>{
      const result=await send();
      if(!done&&sql.includes("ORDER BY seq DESC LIMIT ?")){
        done=true;
        await action(s);
      }
      return result;
    });
    assert.deepEqual(await s.compare({limit:1},race),{status});
    assert(done);
  }
});

test("an explicitly selected retry keeps the published streak when a peer has the same timestamps",async()=>{
  const retry=await capture(at,[offer(40)]),peer=await capture(at,[offer(30)]);
  const result=compareSnapshots(retry,[previous,first,peer],{reportAt});
  assert.deepEqual([result.entries[0].unchangedDays,result.official.observedAt],[2,first.prices.observedAt]);
  assert.equal(compareSnapshots(retry,[previous,peer],{reportAt}).mode,"ambiguous_day");
});

test("the comparison reads the entire index or stops when the bounded walk is exceeded",async t=>{
  const s=await setup(t);
  await s.add(middle);
  for(let i=2;i<64;i++)await s.add(current);
  const result=await s.compare({limit:20});
  assert.equal(result.verifiedRounds,64);
  veto(result.report);
  await s.add(current);
  const reader=monitor(s.client);
  assert.deepEqual(await s.compare({limit:1},reader),{status:"partial"});
  assert.equal(reader.stats.reads,1);
});

test("the final read checks the revision, locators, cleanup floor and live report clock",async t=>{
  for(const [action,status] of [
    [s=>s.db.sql.exec("UPDATE snapshot_official SET reference=randomblob(length(reference))"),"unconfirmed"],
    [s=>s.db.sql.exec("UPDATE snapshot_revisions SET edits=edits+1"),"unconfirmed"],
    [s=>s.db.sql.exec("INSERT INTO snapshot_floor VALUES(1,'2036-03-01')"),"expired"],
    [s=>{s.state.time=reportAt+hour;},"ok"],
    [s=>{s.state.active="other";},"account_changed"]
  ]){
    const s=await setup(t);
    await s.add(current);
    let fences=0;
    const race=monitor(s.client,async(sql,send)=>{
      if(sql.includes("AS registered")&&++fences===2)action(s);
      return send();
    });
    const result=await s.compare({},race);
    assert.equal(fences,2);
    if(status==="ok"){
      assert.equal(result.report.entries[0].state,"expired_since_sample");
      assert.equal(result.report.entries[0].reminder,null);
    }else assert.deepEqual(result,{status});
  }
});
