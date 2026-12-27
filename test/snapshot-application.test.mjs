import test from "node:test";
import assert from "node:assert/strict";
import {id} from "./helpers/snapshot-fixture.mjs";
import {fixture,T,D,H,R,label,listing,detailed,item,facts} from "./helpers/snapshot-application.mjs";

const date=label(T),previous=label(T-D);
const eligible=[-2000,"24h","eligible",false],veto=[null,null,"unknown",true];

test("create explicitly, publish once and reopen the official day on a second connection",async t=>{
  const s=fixture(t);
  assert.equal((await s.app().open(s.profile)).status,"account_changed");
  const session=await s.start();
  assert.equal((await session.official({date:previous})).status,"missing");
  const first=await s.prior(session);
  assert.equal((await session.report()).status,"missing");
  const last=await s.latest(session);
  assert.equal(last.status,"published");
  const fresh=await s.app(s.db.second()).open(s.profile);
  assert.equal(fresh.status,"ok");
  const current=fresh.session,report=await current.report();
  assert.equal(report.status,"ok");
  assert.equal(report.coverage,"confirmed");
  assert.equal(report.report.historyCoverage,"confirmed");
  assert.equal(report.report.baseline.date,"2036-02-29");
  assert.deepEqual(facts(item(report)),eligible);
  assert.equal(item(report).price.totalDeltaMinor,-2000);
  assert.deepEqual((await current.official({date})).run,(await session.read(last)).run);
  assert.equal((await current.read(first)).run.scope.account,s.profile.revision);
});

test("an earlier partial round can veto only one seller after a successful retry",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-H,detailed,true);
  const part=await session.collect();
  assert.equal(part.status,"partial");
  assert.equal(part.candidate,false);
  assert.deepEqual(await session.report(),{status:"partial"});
  assert.equal((await session.official({date})).status,"missing");
  const last=await s.latest(session);
  assert.equal(last.status,"published");
  for(const view of ["latest","official"]){
    const result=await session.report({view,limit:1});
    assert.equal(result.status,"ok");
    assert.equal(result.verifiedRounds,2);
    assert.equal(result.report.selected.observedAt,new Date(T).toISOString());
    assert.deepEqual(facts(item(result)),veto);
    assert.deepEqual(facts(item(result,2)),[-300,"24h","eligible",false]);
  }
});

test("C213 exact legacy registration releases only supported deadlines and preserves both official prices",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-2*H,[listing(38),listing(39,2)]);
  const official=await session.collect();
  assert.equal(official.status,"published");
  s.set(T-H,detailed);
  const saved=await s.legacy();
  const last=await s.latest(session);
  assert.equal(last.status,"additional");
  const r=await session.report({view:"latest",limit:1});
  assert.equal(r.status,"ok");
  assert.equal(r.coverage,"unknown");
  assert.equal(r.report.historyCoverage,"unknown");
  assert.equal(r.verifiedRounds,2);
  assert.equal(r.report.counts.eligible,0);
  assert.equal(r.report.counts.expiring24,0);
  assert.deepEqual(facts(item(r)),veto);
  assert.equal(item(r).urgency,"24h");
  const registration=await session.register(saved);
  assert.equal(registration.status,"ok");
  assert.deepEqual(await session.register(saved),registration);
  assert.equal((await session.read({...saved,...registration})).run.prices.games[0].offers.length,2);
  const now=await session.report({view:"latest",limit:1,reference:last.reference});
  assert.equal(now.status,"ok");
  assert.equal(now.coverage,"confirmed");
  assert.equal(now.verifiedRounds,3);
  assert.equal(item(now).price.basis,"terms_unknown");
  assert.deepEqual(facts(item(now)),veto);
  assert.deepEqual(facts(item(now,2)),[-300,"24h","eligible",false]);
  assert.equal(item(await session.report()).price.listedMinor,3800);
  assert.deepEqual((await session.official({date})).run,(await session.read(official)).run);
  assert.equal((await session.official({date:previous})).run.prices.games[0].offers[0].priceMinor,4000);
});

test("normal refresh preserves the session, signed pages and same-day winner across retries",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-2*H,[listing(35)]);
  const first=await session.collect();
  s.state.access="local-refreshed";
  s.set(T-H,[listing(34)]);
  const middle=await session.collect();
  assert.equal(middle.status,"additional");
  assert.equal(middle.diagnostics.performance.mappingHits,2);
  const page=await session.list({date,limit:1});
  assert.equal(page.items[0].reference,middle.reference);
  const last=await s.latest(session);
  assert.equal(last.sequence,3);
  const tail=await session.list({date,limit:1,cursor:page.nextCursor});
  assert.equal(tail.items[0].reference,first.reference);
  assert.equal(tail.nextCursor,null);
  assert.equal((await session.list({date,limit:1})).items[0].reference,last.reference);
  assert.equal((await session.report({view:"latest",reference:middle.reference})).status,"stale");
  const preferred=await session.report();
  assert.equal(item(preferred).price.listedMinor,3500);
  assert.equal(item(preferred).price.deltaMinor,-500);
  assert(item(preferred).purchaseBlocked);
  const result=await session.report({view:"latest",reference:last.reference,limit:1});
  assert.deepEqual(facts(item(result)),eligible);
  assert.deepEqual(result,await session.report({view:"latest",limit:20}));
});

test("a failed price request is recorded and a completed retry restores the independent market",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-H);
  s.state.error=503;
  s.state.library=[1];
  const error=await session.collect();
  assert.equal(error.status,"failed");
  assert.equal(error.diagnostics.error.status,503);
  assert.equal(error.candidate,false);
  assert.deepEqual(await session.report({view:"latest"}),{status:"partial"});
  assert.equal((await session.read(error)).run.status,"failed");
  assert.equal((await session.official({date})).status,"missing");
  s.state.error=null;
  s.state.library=[];
  const next=await s.latest(session);
  assert.equal(next.status,"published");
  const report=await session.report({view:"latest"});
  assert.deepEqual(facts(item(report)),[-2000,"24h","unknown",true]);
  assert(item(report).eligibility.unknown.includes("earlier_holding"));
  assert.deepEqual(facts(item(report,1,2)),[0,"24h","eligible",false]);
});

test("the latest partial collection never borrows an earlier price and a new retry does not replace the day",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-2*H,[listing(39)]);
  const winner=await session.collect();
  s.set(T-H,detailed,true);
  const part=await session.collect();
  assert.equal((await session.report({view:"latest"})).status,"partial");
  assert.equal((await session.report({view:"latest",reference:part.reference})).status,"partial");
  assert.equal(item(await session.report()).price.listedMinor,3900);
  await s.latest(session);
  const report=await session.report({view:"latest"});
  assert.deepEqual(facts(item(report)),veto);
  assert.equal(item(report,2).reminder,"24h");
  assert.deepEqual((await session.official({date})).run,(await session.read(winner)).run);
});

test("an empty wishlist can win its day without implying free prices or a purchase",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T,[]);
  s.state.wishes=[];
  const zero=await session.collect();
  assert.equal(zero.status,"published");
  assert.equal(zero.attempt.state,"empty");
  const empty=await session.report();
  assert.equal(empty.status,"ok");
  assert.deepEqual(empty.report.entries,[]);
  assert.equal(empty.report.counts.priceDrops,0);
  assert.equal(empty.report.counts.eligible,0);
});

test("no offers, missing prices and a free listing stay distinct",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-H,[],true);
  assert.equal((await session.collect()).status,"partial");
  s.set(T,[]);
  s.state.rows[1].deals=[listing(0)];
  const receipt=await session.collect();
  assert.equal(receipt.status,"published");
  s.confirm((await session.read(receipt)).run);
  const result=await session.report();
  assert.equal(result.report.games[0].coverage,"no_offers");
  assert.equal(result.report.entries.length,1);
  assert.equal(item(result,1,2).price.listedMinor,0);
  assert(item(result,1,2).purchaseBlocked);
});

test("an attempt spanning Beijing midnight stays on its start date and cannot be backfilled",async t=>{
  const s=fixture(t),session=await s.start();
  const midnight=Date.parse(date+"T00:00:00+08:00");
  s.set(midnight-1,detailed);
  s.state.finish=midnight;
  const crossed=await session.collect();
  assert.equal(crossed.status,"cross_midnight");
  assert.equal(crossed.date,previous);
  assert.equal(crossed.candidate,false);
  assert.equal((await session.list({date})).items.length,0);
  assert.equal((await session.official({date:previous})).status,"missing");
  s.state.finish=undefined;
  s.set(midnight+1);
  assert.equal((await session.collect()).status,"published");
  assert.equal((await session.report()).status,"missing");
});

test("gap dates label observations, never a new daily drop, and expire on the thirtieth boundary",async t=>{
  const s=fixture(t),session=await s.start();
  const early=T-2*D,baselineDate=label(early);
  s.set(early,[listing(40)]);
  const p=await session.collect();
  assert.equal(p.status,"published");
  await s.latest(session);
  assert.equal((await session.report()).status,"missing");
  const between=await session.report({baselineDate});
  assert.equal(between.report.mode,"gap");
  assert.equal(between.report.baseline.daysApart,2);
  assert.equal(item(between).price.change,"observed_lower");
  assert.equal(between.report.counts.priceDrops,0);
  s.state.now=early+29*D;
  assert.equal((await session.read(p)).status,"ok");
  s.state.now=early+30*D;
  assert.equal((await session.read(p)).status,"expired");
  assert.equal((await session.report({baselineDate})).status,"expired");
});

test("A to B to A issues three revisions, including same provider settings on return",async t=>{
  const s=fixture(t),a=await s.start();
  await s.prior(a);
  s.set(T-H);
  await a.collect();
  const last=await s.latest(a);
  const oldPage=await a.list({date,limit:1});
  const second=(await s.app(s.db.second()).open(s.profile)).session;
  const bProfile=s.createProfile();
  const b=(await a.switchAccount(bProfile)).session;
  for(const op of [a.report(),second.report(),second.official({date}),a.read(last),second.collect()])
    assert.equal((await op).status,"account_changed");
  assert.equal((await b.official({date})).status,"missing");
  assert.equal((await b.list({date})).items.length,0);
  const firstB=await b.collect();
  assert.equal(firstB.status,"published");
  assert.equal(firstB.diagnostics.performance.mappingHits,0);
  assert.equal((await b.read(last)).status,"invalid");
  assert.equal((await b.list({date,cursor:oldPage.nextCursor,limit:1})).status,"invalid");
  assert.equal((await b.report()).status,"missing");
  const fresh=s.createProfile();
  const a3=(await b.switchAccount(fresh)).session;
  assert.equal(new Set([s.profile,bProfile,fresh].map(x=>x.revision)).size,3);
  assert.equal((await a3.list({date})).items.length,0);
  assert.equal((await s.app().open(s.profile)).status,"account_changed");
  assert.equal((await a3.collect()).status,"published");
});

test("changing accounts during a normal local provider request discards the old collection",async t=>{
  const s=fixture(t),a=await s.start();
  s.set(T);
  let b;
  s.state.onPrices=async()=>{
    const changed=await a.switchAccount(s.createProfile());
    b=changed.session;
  };
  const old=await a.collect();
  assert.deepEqual(old,{status:"account_changed"});
  assert.equal((await b.official({date})).status,"missing");
  assert.equal((await b.list({date})).items.length,0);
  s.state.onPrices=null;
  assert.equal((await b.collect()).status,"published");
});

test("after the last matching legacy registration the prior price still needs its own evidence",async t=>{
  const s=fixture(t),session=await s.start();
  s.set(T-D-H,detailed);
  const old1=await s.legacy(),old2=await s.legacy();
  await s.prior(session);
  await s.latest(session);
  for(const old of [old2,old1]){
    const r=await session.report();
    assert.equal(r.coverage,"unknown");
    assert.equal(item(r).price.deltaMinor,null);
    assert(item(r).purchaseBlocked);
    assert.equal((await session.register(old)).status,"ok");
  }
  const result=await session.report();
  assert.equal(result.coverage,"confirmed");
  assert.equal(item(result).price.comparison,"prior_unconfirmed");
  assert.equal(item(result).price.deltaMinor,null);
  assert.equal(item(result,2).price.deltaMinor,-300);
  assert.equal(item(result).price.listedMinor,2000);
});

test("only live host checks can establish checkout and ownership, and still expire",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T);
  const row=await session.collect();
  const run=(await session.read(row)).run;
  const ordinary=await session.report();
  assert.equal(item(ordinary).price.deltaMinor,-2000);
  assert.equal(item(ordinary).price.totalDeltaMinor,null);
  assert.equal(item(ordinary).eligibility.status,"unknown");
  s.confirm(run,{validUntil:R,feeMinor:2100});
  s.state.now=R-1;
  const before=await session.report();
  assert.equal(item(before).price.totalDeltaMinor,100);
  assert.equal(item(before).eligibility.status,"eligible");
  s.state.now=R;
  assert.equal(item(await session.report()).eligibility.status,"unknown");
  s.state.now=R+D;
  assert.equal((await session.report({date})).status,"stale");
});

test("confirmed early subscription blocks the same game, not a similarly priced sibling",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.state.owned=[id(1)];
  s.set(T-H,[],true);
  assert.equal((await session.collect()).status,"partial");
  s.state.owned=[];
  await s.latest(session);
  const out=await session.report();
  assert.deepEqual(facts(item(out)),[-2000,"24h","unknown",true]);
  assert.deepEqual(facts(item(out,1,2)),[0,"24h","eligible",false]);
});

test("an older unindexed daily publication can be read without granting verified coverage",async t=>{
  const s=fixture(t),session=await s.start();
  s.set(T-D,[listing(40),listing(40,2)]);
  const base=await s.legacy({publish:true});
  s.set(T);
  const today=await s.legacy({publish:true});
  s.state.now=R;
  const latest=(await session.official({date})).run;
  s.confirm(latest);
  const r=await session.report();
  assert.equal(r.coverage,"unknown");
  assert.equal(r.inventory.today.registered,0);
  assert.equal(r.inventory.baseline.registered,0);
  assert.deepEqual(facts(item(r)),veto);
  assert.equal((await session.list({date})).items.length,0);
  assert.equal((await session.register(today)).status,"ok");
  assert.equal((await session.report()).coverage,"unknown");
  assert.equal((await session.register(base)).status,"ok");
  const after=await session.report();
  assert.equal(after.coverage,"confirmed");
  assert.equal(after.inventory.today.registered,1);
  assert.equal(after.inventory.baseline.registered,1);
  assert.deepEqual(facts(item(after)),eligible);
  assert.deepEqual((await session.official({date})).run,latest);
});

test("verified diagnostic rows remain distinct from complete observations in each day's inventory",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  s.set(T-3*H);
  s.state.error=503;
  assert.equal((await session.collect()).status,"failed");
  s.state.error=null;
  s.set(T-2*H,[listing(42)],true);
  assert.equal((await session.collect()).status,"partial");
  s.set(T-H,[listing(30)]);
  const first=await session.collect();
  await s.latest(session);
  const r=await session.report({view:"latest",limit:1});
  assert.deepEqual(r.inventory.today,{date,registered:4,complete:2,partial:1,failed:1});
  assert.deepEqual(r.inventory.baseline,{date:previous,registered:1,complete:1,partial:0,failed:0});
  assert.deepEqual(facts(item(r)),eligible);
  assert.equal(first.sequence,3);
});

test("a profile change on the second connection stops the first worker from publishing old data",async t=>{
  const s=fixture(t),a=await s.start();
  s.set(T);
  const other=(await s.app(s.db.second()).open(s.profile)).session;
  let b;
  s.state.onPrices=async()=>{
    b=(await other.switchAccount(s.createProfile())).session;
  };
  const old=await a.collect();
  assert.deepEqual(old,{status:"account_changed"});
  assert.equal((await b.list({date})).items.length,0);
  assert.equal((await b.official({date})).status,"missing");
});

test("the first publication is fixed when daily and later prices oscillate",async t=>{
  const s=fixture(t),session=await s.start();
  await s.prior(session);
  const seen=[];
  for(const [i,n] of [37,12,45,25,35].entries()){
    s.set(T-5*H+i*H,[listing(n)]);
    const receipt=await session.collect();
    assert.equal(receipt.status,i?"additional":"published");
    const report=await session.report({view:"latest",limit:2});
    seen.push(item(report).price.deltaMinor);
    assert.equal(item(await session.report()).price.listedMinor,3700);
  }
  assert.deepEqual(seen,[-300,-2800,500,-1500,-500]);
});

test("unresolved older packages outside the two comparison dates never fill or veto this pair",async t=>{
  const s=fixture(t),session=await s.start();
  s.set(T-2*D,detailed);
  const old=await s.legacy();
  await s.prior(session);
  await s.latest(session);
  const r=await session.report();
  assert.deepEqual(facts(item(r)),eligible);
  assert.equal((await session.register(old)).status,"ok");
  assert.deepEqual(await session.report(),r);
});
