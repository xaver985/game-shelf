import test from "node:test";
import assert from "node:assert/strict";
import {assessSnapshots} from "../src/snapshot-assessment.mjs";
import {assessSnapshotHistory,compareSnapshotHistory} from "../src/snapshot-history-compare.mjs";
import {encodeSnapshot,decodeSnapshot} from "../src/snapshot-codec.mjs";
import {prepareSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {at,expected,id} from "./helpers/snapshot-fixture.mjs";
import {atDate,capture,day,hour,offer,plan,series} from "./helpers/snapshot-series.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";

const {scope,date,reportAt}=expected;
const iso=ms=>new Date(ms).toISOString(),expiry=iso(reportAt+hour);
const terms={editionId:7,packageId:12,license:"permanent",renewal:null,
  drm:[{id:61}],platforms:[{id:2}],expiry};
const quote=(amount,extra={},shop=1)=>offer(amount,{...terms,...extra},shop);
const read=(current,history=[prior],options={})=>{
  const result=assessSnapshots(current,history,{scope,reportAt,historyCoverage:"confirmed",...options});
  assert.equal(result.status,"ok");
  return result.report;
};
const prior=await capture(at-day,[quote(40)]),now=await capture(at,[quote(25)]);
const conditions={region:true,platform:true,activation:true,license:true,renewal:true,promotion:true,prerequisites:true};
const cost={tax:"included",taxMinor:0,feeMinor:0};
function check(run=now,fields={},index=0){
  return {scope,observedAt:run.prices.observedAt,finishedAt:run.finishedAt,gameId:id(1),
    offer:run.prices.games[0].offers[index],validUntil:reportAt+1,ownership:"not_owned",conditions,cost,...fields};
}
const first=(checks=[],run=now,history=[prior])=>read(run,history,{checks}).entries[0];
const shop=(report,n)=>report.entries.find(e=>e.offer.shopId===n);

test("confirmed listing is independent of tax, account coverage and buying",()=>{
  const r=read(decodeSnapshot(encodeSnapshot(now)));
  const e=r.entries[0];
  assert.deepEqual([r.market,r.currency,r.sourceCoverage,r.mode,e.price.basis,e.price.deltaMinor,e.reminder],
    ["CN","CNY","confirmed","adjacent","confirmed",-1500,"24h"]);
  assert.deepEqual([e.price.checkout.status,e.price.totalDeltaMinor,e.ownership.game,e.ownership.relation,
    e.eligibility.status,e.purchaseBlocked,r.counts.eligible],["unknown",null,"not_found","unknown","unknown",true,0]);
  assert(!("alternative" in e||"applicableLowest" in r.games[0]||"deltaMinor" in e));
  assert(!JSON.stringify(r).includes(scope.account));
});

test("final cost can reverse the listed saving; duplicate attestations are idempotent",()=>{
  const checks=[check(prior),check(now,{cost:{tax:"additional",taxMinor:50,feeMinor:1700}})];
  const e=first(checks);
  assert.deepEqual([e.price.deltaMinor,e.price.checkout.totalMinor,e.price.previousTotalMinor,
    e.price.totalDeltaMinor,e.eligibility.status,e.purchaseBlocked],[-1500,4250,4000,250,"eligible",false]);
  assert.deepEqual(first([...checks,...checks].reverse()),e);
  assert.equal(first([check()]).price.totalDeltaMinor,null);
});

test("incomplete and invalid charges cannot become zero or overflow; a mismatch is local",()=>{
  for(const c of [{},null,{...cost,taxMinor:10},{...cost,feeMinor:-1},{...cost,feeMinor:0.5},
    {...cost,feeMinor:Number.MAX_SAFE_INTEGER},{...cost,tax:"unknown"},{...cost,currency:"USD"}]){
    const e=first([check(now,{cost:c})]);
    assert.deepEqual([e.price.checkout.totalMinor,e.price.deltaMinor,e.reminder,e.eligibility.status],
      [null,-1500,"24h","unknown"]);
  }
  const pair=[check(),check(now,{cost:{...cost,feeMinor:1}})];
  assert.equal(first(pair).price.checkout.status,"conflict");
  assert.deepEqual(first(pair),first(pair.toReversed()));
  assert.equal(first(pair).purchaseBlocked,true);
});

test("all checkout restrictions veto independently without erasing a price",()=>{
  for(const key of Object.keys(conditions)){
    const denied=first([check(now,{conditions:{...conditions,[key]:false}})]);
    assert.deepEqual([denied.eligibility.status,denied.eligibility.blocked,denied.reminder,denied.price.deltaMinor],
      ["blocked",[key],null,-1500]);
    const missing={...conditions};
    delete missing[key];
    const incomplete=first([check(now,{conditions:missing})]);
    assert.equal(incomplete.eligibility.status,"unknown");
    const pair=[check(),check(now,{conditions:{...conditions,[key]:false}})];
    assert.equal(first(pair).eligibility.conditions[key],"conflict");
    assert.equal(first(pair).eligibility.status,"unknown");
    assert.deepEqual(first(pair),first(pair.toReversed()));
  }
});

test("evidence from two partial checkout records cannot be spliced",()=>{
  const a=check(),b=check();
  delete a.ownership;
  delete b.cost;
  const e=first([a,b]);
  assert.deepEqual(e.eligibility.unknown,["fragmented_checks"]);
  assert(e.purchaseBlocked);
});

test("a positive attestation cannot move between capture, shop, price, product, account or day",()=>{
  const original=check();
  for(const field of [{scope:{...scope,market:"US"}},{scope:{...scope,currency:"USD"}},
    {scope:{...scope,account:"other"}},{gameId:id(2)},{observedAt:iso(at+1)},
    {finishedAt:iso(at+1)},{validUntil:reportAt},{validUntil:"infinite"},
    ...[{shopId:2},{editionId:9},{productId:1},{packageId:9},{priceMinor:1500},{platforms:[{id:3,name:null}]},
      {activation:[{id:3,name:null}]},{voucher:"other"},{license:"bundle"},{expiresAt:null}]
      .map(change=>({offer:{...original.offer,...change}}))]){
    const e=first([{...original,...field}]);
    assert.deepEqual([e.eligibility.status,e.ownership.relation,e.price.deltaMinor],["unknown","unknown",-1500]);
  }
  assert.equal(first([check(prior)]).purchaseBlocked,true);
  assert.equal(first([check(),check(now,{scope:{...scope,account:"retired"},ownership:"owned"})]).purchaseBlocked,false);
});

test("cross-platform, bundle, variant, license, voucher and renewal changes are not a price movement",async()=>{
  for(const change of [{platforms:[{id:3}]},{drm:[{id:9}]},{editionId:"7"},{productId:"deluxe"},{packageId:13},
    {voucher:"WELCOME"},{license:"temporary"},{renewal:plan(31)},{renewal:"month"}]){
    const run=await capture(at,[quote(25,change)]);
    const e=first([],run);
    assert.deepEqual([e.price.deltaMinor,e.price.totalDeltaMinor,e.price.change,e.purchaseBlocked],[null,null,null,true]);
  }
});

test("missing stable identity, named-only DRM, incomplete renewal and duplicated IDs stay observations",async()=>{
  for(const change of [{editionId:null},{productId:null,packageId:null},{platforms:[{name:"Linux"}]},
    {drm:[{name:"Steam"}]},{platforms:[{id:1},{id:1}]},{license:null},{license:"subscription"},{renewal:"month"}]){
    const old=await capture(at-day,[quote(40,change)]),run=await capture(at,[quote(25,change)]);
    const e=first([check(run)],run,[old]);
    assert.deepEqual([e.price.deltaMinor,e.price.listedMinor,e.purchaseBlocked],[null,2500,true]);
  }
});

test("renewal and coupon prices retain conditions and never grant eligibility implicitly",async()=>{
  const extra={license:"subscription",renewal:plan(30),voucher:"WELCOME"};
  const old=await capture(at-day,[quote(40,extra)]),run=await capture(at,[quote(25,extra)]);
  const e=first([],run,[old]);
  assert.deepEqual([e.price.deltaMinor,e.price.discount,e.reminder,e.purchaseBlocked],[-1500,"voucher",null,true]);
  const no=first([check(run,{conditions:{...conditions,renewal:false,promotion:false}})],run,[old]);
  assert.deepEqual(no.eligibility.blocked,["renewal","promotion"]);
  assert.equal(no.price.checkout.totalMinor,2500);
});

test("unknown and closed-set coverage cannot be confused with collector completeness",()=>{
  for(const coverage of ["partial","unknown"]){
    const r=read(now,[prior],{historyCoverage:coverage,checks:[check()]});
    const e=r.entries[0];
    assert.deepEqual([r.sourceCoverage,r.historyCoverage,e.price.deltaMinor,e.purchaseBlocked,e.reminder],
      ["confirmed",coverage,null,true,"24h"]);
  }
  const r=assessSnapshots(now,[prior],{scope,reportAt,checks:[check()]}).report;
  assert.deepEqual([r.historyCoverage,r.counts.priceDrops,r.counts.eligible],["unknown",0,0]);
});

test("no offers, no response, bad currencies and explicit zero remain distinct",async()=>{
  const none=await capture(at,[]),missing=await capture(at,[],at,{prices:[]});
  const invalid=await capture(at,[quote(25,{price:{amount:25,currency:"USD"}})]);
  const failure=await capture(at,[],at,{prices:new Response("",{status:503})});
  for(const [run,answer,status] of [[none,"no_offers","confirmed"],[missing,"missing","partial"],
    [invalid,"partial","partial"],[failure,"request_failed","failed"]]){
    const r=read(run);
    assert.deepEqual([r.games[0].coverage,r.sourceCoverage,r.entries.length,r.counts.priceDrops,r.counts.eligible],
      [answer,status,0,0,0]);
  }
  const free=await capture(at,[quote(0)]),e=first([check(free)],free);
  assert.deepEqual([e.price.listedMinor,e.reminder,e.eligibility.status],[0,null,"blocked"]);
  assert.equal(first([],now,[none]).price.deltaMinor,null);
});

test("a conflict at one shop cannot contaminate an independent seller or produce a lowest-price claim",async()=>{
  const old=await capture(at-day,[quote(40),quote(40,{},2)]);
  const run=await capture(at,[quote(20),quote(21),quote(25,{},2),quote(25,{},2)]);
  const r=read(run,[old],{checks:[check(run,{},2)]});
  assert.deepEqual([r.counts.offers,r.counts.priceDrops,r.counts.eligible,r.counts.expiring24],[3,1,1,1]);
  for(const e of r.entries.filter(x=>x.offer.shopId===1))
    assert.deepEqual([e.price.status,e.price.deltaMinor,e.reminder,e.purchaseBlocked],["conflict",null,null,true]);
  assert.equal(shop(r,2).price.deltaMinor,-1500);
});

test("one shop's restrictions leave the second price and deadline intact",async()=>{
  const deals=n=>[quote(n),quote(n,{},2)];
  const old=await capture(at-day,deals(40)),run=await capture(at,deals(25));
  const r=read(run,[old],{checks:[check(run,{conditions:{...conditions,region:false}})]});
  assert.deepEqual(r.entries.map(e=>[e.price.deltaMinor,e.reminder,e.eligibility.status]),
    [[-1500,null,"blocked"],[-1500,"24h","unknown"]]);
});

test("partial evidence still allows another verified deadline but no comparison or purchase",async()=>{
  const run=await capture(at,[quote(25)],at+1,{wishes:[1,2]});
  const r=read(run,[prior],{checks:[check(run)]});
  const e=shop(r,1);
  assert.deepEqual([r.mode,r.sourceCoverage,r.games[1].coverage,e.price.deltaMinor,e.reminder,e.purchaseBlocked],
    ["incomplete","partial","missing",null,"24h",true]);
});

test("library, manual collection, unredeemed, subscription and possible activation are different facts",async()=>{
  for(const [input,answer] of [[{library:[1]},"in_library"],[{collection:[{id:id(1)}]},"in_collection"],
    [{copies:[{game:{id:id(1)},redeemed:false}]},"unredeemed"],[{subscriptions:[id(1)]},"subscription"],
    [{copies:[{game:{id:id(1)},redeemed:true}]},"unknown"],[{copies:[{game:{id:id(1)}}]},"unknown"]]){
    const run=await capture(at,[quote(25)],at,input);
    const e=first([check(run)],run);
    assert.deepEqual([e.ownership.game,e.eligibility.status,e.purchaseBlocked,e.reminder],[answer,"unknown",true,null]);
    assert.equal(e.price.deltaMinor,answer==="unknown"?null:-1500);
  }
  const owned=await capture(at,[quote(25)],at,{library:[1],collection:[{id:id(1)}],subscriptions:[id(1)],
    copies:[{game:{id:id(1)},redeemed:false},{game:{id:id(1)},redeemed:true}]});
  assert.deepEqual(read(owned).games[0].ownership.evidence,{inSteam:true,inCollection:true,redeemedCopy:true,
    unredeemedCopies:1,subscription:true});
});

test("a base game, DLC, bundle component, other activation or platform does not grant full ownership",async()=>{
  const run=await capture(at,[quote(25)],at,{library:[1]});
  for(const ownership of ["base_only","dlc_only","partial_bundle","other_edition","other_platform",
    "activation_unknown","subscription","owned","unredeemed"]){
    const e=first([check(run,{ownership})],run);
    assert.deepEqual([e.ownership.game,e.ownership.relation,e.price.deltaMinor,e.purchaseBlocked],
      ["in_library",ownership,-1500,true]);
    assert.equal(e.eligibility.status,["owned","unredeemed"].includes(ownership)?"blocked":"unknown");
  }
  assert.equal(first([],run).ownership.relation,"unknown");
});

test("conflicting ownership is not settled by ordering, and a game match does not identify a bundle",()=>{
  const records=[check(),check(now,{ownership:"owned"})];
  for(const checks of [records,records.toReversed(),[...records,records[0]]]){
    const e=first(checks);
    assert.deepEqual([e.ownership.relation,e.eligibility.status,e.price.deltaMinor],["conflict","unknown",-1500]);
  }
});

test("tied owned summaries with distinct underlying sources preserve the price and withhold ownership",async()=>{
  const a=await capture(at,[quote(25)],at,{library:[1]}),b=await capture(at,[quote(25)],at,{collection:[{id:id(1)}]});
  for(const history of [[prior,a,b],[b,prior,a]]){
    const r=read(await capture(at+100,[quote(26)]),history,{view:"official"});
    assert.deepEqual(r.games[0].ownership,{status:"conflict",evidence:null});
    assert.equal(r.entries[0].price.deltaMinor,-1500);
    assert(r.entries[0].purchaseBlocked);
  }
});

test("old account facts cannot veto or supply the baseline, nor can an untrusted scope opt in",async()=>{
  const other=structuredClone(prior);
  other.scope.account="other";
  const r=read(now,[other]);
  assert.equal(r.entries[0].price.deltaMinor,null);
  assert.deepEqual(read(now,[prior,other]),read(now));
  assert.deepEqual(assessSnapshots(now,[],{scope:other.scope,reportAt}),{status:"account_changed"});
  for(const wrong of [{currency:"USD"},{version:2},{group:"giveaway"},{market:"US"},{source:"other"}])
    assert.deepEqual(assessSnapshots(now,[],{scope:{...scope,...wrong},reportAt}),{status:"invalid"});
});

test("a counter, status or minor-unit forgery cannot turn into a complete comparison",()=>{
  for(const mutate of [r=>r.prices.coverage.validOffers++,r=>r.ownership.byGame.set(id(1),"owned"),
    r=>r.prices.games[0].offers[0].priceMinor=1.2,r=>r.prices.currency="USD",r=>r.scope.version=2]){
    const fake=structuredClone(now);
    mutate(fake);
    assert.deepEqual(assessSnapshots(fake,[prior],{scope,reportAt,historyCoverage:"confirmed"}),{status:"invalid"});
    assert.deepEqual(assessSnapshots(now,[fake],{scope,reportAt,historyCoverage:"confirmed"}),{status:"invalid"});
  }
});

test("an inactive, future or crossing-midnight observation cannot authorize a price difference",async()=>{
  for(const extra of [{expiry:iso(reportAt)},{expiry:iso(at)},{startsAt:iso(at+1)},{startsAt:iso(reportAt+1)}]){
    const run=await capture(at,[quote(25,extra)]);
    const e=first([check(run)],run);
    assert.deepEqual([e.price.deltaMinor,e.reminder,e.purchaseBlocked],[null,null,true]);
  }
  const midnight=Date.parse(date+"T00:00:00+08:00");
  const cross=await capture(midnight-1,[quote(25)],midnight);
  for(const run of [cross,prior,await capture(reportAt+1,[quote(25)])]){
    const e=first([check(run)],run);
    assert.deepEqual([e.price.deltaMinor,e.reminder,e.purchaseBlocked],[null,null,true]);
  }
});

test("expired history or an intervening broken day cannot become a drop; explicit gaps are labeled",async()=>{
  const gap=await capture(at-2*day,[quote(40)]),expired=await capture(at-30*day,[quote(40)]);
  const broken=await capture(at-day,[],at-day,{prices:[]}),tie=await capture(at-day,[quote(39)]);
  for(const [history,confidence] of [[[expired],"expired"],[[broken,gap],"partial"],[[tie,prior,gap],"conflict"],
    [[prior,gap,tie],"conflict"]]){
    const r=read(now,history,{checks:[check()]});
    assert.deepEqual([r.historyCoverage,r.counts.comparable,r.counts.eligible],[confidence,0,0]);
  }
  const r=read(now,[gap]);
  assert.deepEqual([r.entries[0].price.change,r.entries[0].price.deltaMinor,r.counts.priceDrops],["observed_lower",-1500,0]);
});

test("same-day earlier ownership never supplies a price or grants a purchase from a later absence",async()=>{
  const held=await capture(at-hour,[quote(38)],at-hour,{library:[1]});
  const e=first([check()],now,[held,prior]);
  assert.deepEqual([e.ownership.game,e.price.deltaMinor,e.eligibility.unknown],["not_found",-1500,["earlier_holding"]]);
  const official=read(now,[prior,held],{view:"official",checks:[check()]});
  assert.deepEqual([official.entries[0].ownership.game,official.entries[0].price.deltaMinor,
    official.entries[0].eligibility.status],["in_library",-200,"unknown"]);
});

test("detailed conflicting renewals veto a partial retry in both orders without spoiling another shop",async()=>{
  const plans=n=>[30,35,38].map((p,i)=>quote(40+i,{renewal:plan(n+p)}));
  const b=await capture(at-hour,plans(0)),c=await capture(at-hour,plans(1));
  const retry=await capture(at,[quote(25,{renewal:"month"}),quote(30,{},2)],at+1,{wishes:[1,2]});
  const base=await capture(at-day,[quote(40,{renewal:"month"})]);
  for(const history of [[b,c,base],[base,c,b]]){
    const r=read(retry,history);
    assert.deepEqual([shop(r,1).reminder,shop(r,1).price.deltaMinor,shop(r,1).purchaseBlocked,shop(r,2).reminder],
      [null,null,true,"24h"]);
  }
});

async function fixture(t){
  let sqlDate=atDate(at-day);
  const db=snapshotDb(t,()=>sqlDate),reader=monitor(db.second()),s=await series(db,reportAt-day);
  await s.add(prior,true);
  sqlDate=date;s.state.time=reportAt;
  const first=await s.add(await capture(at-hour,[quote(37)]),true);
  const last=await s.add(now);
  const assess=(input={},conn=reader)=>assessSnapshotHistory(conn,s.authority,{date,view:"latest",limit:1,...input});
  return {...s,db,reader,assess,first,last};
}

test("cold assessment pins the actual publication and never trusts caller-supplied coverage or conditions",async t=>{
  const s=await fixture(t);
  const input={reference:s.last,historyCoverage:"confirmed",checks:[check()]};
  const latest=await s.assess(input),official=await s.assess({view:"official"});
  for(const [r,amount] of [[latest,2500],[official,3700]]){
    assert.deepEqual([r.status,r.verifiedRounds,r.coverage,r.report.historyCoverage],["ok",2,"unknown","unknown"]);
    const e=r.report.entries[0];
    assert.deepEqual([e.price.listedMinor,e.price.deltaMinor,e.purchaseBlocked,e.reminder],[amount,null,true,"24h"]);
  }
  assert.deepEqual(await s.assess({limit:2}),latest);
  assert.deepEqual(await s.assess({reference:s.first}),{status:"stale"});
  assert.deepEqual(await s.assess({cursor:"untrusted"}),{status:"invalid"});
  assert.equal(s.reader.stats.writes,0);
});

test("an unregistered old package cannot produce a confident delta or enable sparse renewal advice",async t=>{
  const s=await fixture(t);
  const options={...s.authority,attemptId:crypto.randomUUID(),date,reportAt};
  const pack=await prepareSnapshot(await capture(at-1000,[quote(35,{renewal:plan(34)})]),options);
  assert.equal((await stageSnapshot(s.db,pack,{...options,envelopeId:pack.envelopeId})).status,"ok");
  await s.add(await capture(at+1000,[quote(22,{renewal:"month"})]));
  const r=await s.assess();
  assert.deepEqual([r.coverage,r.verifiedRounds,r.report.counts.priceDrops,r.report.counts.eligible],["unknown",3,0,0]);
  assert.equal(r.report.entries[0].reminder,null);
  assert.equal(s.reader.stats.writes,0);
});

test("a changed pointer or account during assessment returns status only",async t=>{
  const s=await fixture(t);
  const good=await compareSnapshotHistory(s.reader,s.authority,{date,view:"latest"});
  assert.equal(good.report.entries[0].deltaMinor,-1500);
  let n=0;
  const reader=monitor(s.db.second(),(sql,send)=>{
    if(sql.includes("AS registered")&&++n===2){
      const result=s.db.sql.prepare("DELETE FROM snapshot_official WHERE archive_day=?").run(date);
      assert.equal(result.changes,1);
    }
    return send();
  });
  assert.deepEqual(await s.assess({},reader),{status:"missing"});
  assert.equal(n,2);
  s.state.active="retired";
  assert.deepEqual(await s.assess(),{status:"account_changed"});
  assert.equal(reader.stats.writes,0);
});

test("a simultaneous peer of an explicit retry can veto only the conflicting product",async()=>{
  const twin=n=>[quote(n),quote(29,{},2)],old=await capture(at-day,twin(40));
  const start=await capture(at-hour,twin(38)),other=await capture(at,twin(22)),last=await capture(at,twin(25));
  for(const h of [[start,other,old],[old,other,start,other],[other,old,start]]){
    const r=read(last,h,{checks:[check(last),check(last,{},1)]});
    const veto=shop(r,1),ok=shop(r,2);
    assert.deepEqual([veto.price.status,veto.price.deltaMinor,veto.reminder,veto.purchaseBlocked],
      ["conflict",null,null,true]);
    assert.deepEqual([ok.price.deltaMinor,ok.reminder,ok.purchaseBlocked],[0,"24h",false]);
  }
});

test("a future provider time or a contradictory checkout cannot trigger a targeted alert",async()=>{
  const future=await capture(at,[quote(25,{timestamp:iso(reportAt+1)})]);
  for(const [run,history] of [[future,[prior]],[now,[await capture(at-day,[quote(40,{timestamp:iso(at)})])]]])
    assert.equal(first([],run,history).price.deltaMinor,null);
  assert.equal(first([],future).reminder,null);
  assert.equal(first([check(),check(now,{conditions:{...conditions,activation:false}})]).reminder,null);
  assert.equal(first([check(),check(now,{ownership:"owned"})]).reminder,null);
});

test("the earliest verified day and the latest retry have separate prices, costs and claims",async()=>{
  const early=await capture(at-hour,[quote(35)]);
  const checks=[check(early,{ownership:"owned"}),check()];
  const daily=read(now,[prior,early],{view:"official",checks}),latest=read(now,[early,prior],{checks});
  assert.deepEqual([daily.entries[0].price.deltaMinor,daily.entries[0].ownership.relation,daily.counts.eligible],
    [-500,"owned",0]);
  assert.deepEqual([latest.entries[0].price.deltaMinor,latest.entries[0].ownership.relation,latest.counts.eligible],
    [-1500,"not_owned",1]);
});

test("a missing or ambiguous prior price cannot contradict an independently verified current checkout",async()=>{
  for(const old of [await capture(at-day,[]),await capture(at-day,[quote(40),quote(38)])]){
    const e=first([check()],now,[old]);
    assert.deepEqual([e.price.status,e.price.deltaMinor,e.eligibility.status,e.reminder],["confirmed",null,"eligible","24h"]);
    assert.deepEqual([first([],now,[old]).eligibility.status,first([],now,[old]).purchaseBlocked],["unknown",true]);
  }
});
