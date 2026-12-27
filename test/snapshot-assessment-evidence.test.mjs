import test from "node:test";
import assert from "node:assert/strict";
import {assessSnapshots} from "../src/snapshot-assessment.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {encodeSnapshot,decodeSnapshot} from "../src/snapshot-codec.mjs";
import {at,expected,id,sample} from "./helpers/snapshot-fixture.mjs";
import {day,hour,offer,plan} from "./helpers/snapshot-series.mjs";

const {scope,reportAt}=expected;
const iso=ms=>new Date(ms).toISOString(),early=at-hour;
const listing=(n,shop=1,extra={})=>offer(n,{license:"permanent",editionId:"E",packageId:11,renewal:null,
  drm:[{id:61}],platforms:[{id:3}],expiry:iso(reportAt+day),...extra},shop);
const prices=(a,b)=>[listing(a),listing(b,2)];
const row=(deals,n=1)=>({id:id(n),deals});
const other=row([listing(31)],2); // deliberately the same SKU, edition and store
const detailed=[30,34,38].map((p,i)=>listing(39+i,1,{renewal:plan(p)}));
async function run(now,deals,{finish=now+5,missing=false,...options}={}){
  const value=await sample({now,finish,wishes:[1,2],waitlist:[],
    prices:missing?[row(deals)]:[row(deals),other],...options});
  return decodeSnapshot(encodeSnapshot(value));
}
const previous=await run(at-day,prices(42,40)),current=await run(at,prices(22,37));
const conditions={region:true,platform:true,activation:true,license:true,renewal:true,promotion:true,prerequisites:true};
function checks(r){
  return r.prices.games.flatMap(g=>g.offers.map(offer=>({
    scope:r.scope,observedAt:r.prices.observedAt,finishedAt:r.finishedAt,gameId:g.gameId,offer,
    validUntil:reportAt+1,conditions,ownership:"not_owned",cost:{tax:"included",taxMinor:0,feeMinor:0}
  })));
}
function read(history,r=current,options={}){
  const before=[r,...history].map(encodeSnapshot);
  const out=assessSnapshots(r,history,{scope,reportAt,historyCoverage:"confirmed",checks:checks(r),...options});
  assert.equal(out.status,"ok");
  assert.deepEqual([r,...history].map(encodeSnapshot),before);
  return out.report;
}
const get=(report,shop=1,n=1)=>report.entries.find(e=>e.gameId===id(n)&&e.offer.shopId===shop);
const facts=e=>[e.price.deltaMinor,e.reminder,e.eligibility.status,e.purchaseBlocked];
const regular=[-2000,"24h","eligible",false],withheld=[null,null,"unknown",true];
const safe=read([previous]);
const seller2=get(safe,2),sibling=get(safe,1,2);
assert.deepEqual(facts(get(safe)),regular);
const positives=[
  ["Steam library",{library:[1]}],["manual collection",{collection:[{id:id(1)}]}],
  ["subscription",{subscriptions:[id(1)]}],["unredeemed key",{copies:[{game:{id:id(1)},redeemed:false}]}]
];

for(const [label,opt] of positives)test(label+" survives a missing sibling price without taking over the current SKU",async()=>{
  const full=await run(early,prices(39,38),opt),part=await run(early,prices(39,38),{...opt,missing:true});
  assert.deepEqual(part.ownership,full.ownership);
  const control=read([previous,full]);
  for(const h of [[previous,part],[part,previous],[part,part,previous]]){
    const out=read(h);
    assert.deepEqual(out.entries,control.entries);
    assert.deepEqual(get(out,1,2),sibling);
    for(const shop of [1,2]){
      const e=get(out,shop);
      assert.deepEqual(facts(e),[shop===1?-2000:-300,"24h","unknown",true]);
      assert.deepEqual(e.ownership,{game:"not_found",relation:"not_owned"});
      assert.deepEqual(e.eligibility.unknown,["earlier_holding"]);
    }
    assert.equal(out.counts.eligible,1);
    assert.equal(out.official.observedAt,current.prices.observedAt);
  }
});

for(const coverage of ["confirmed","partial","unknown"])test("same-store terms survive sibling gaps with "+coverage+" history",async()=>{
  const full=await run(early,[...detailed,listing(38,2)]);
  const part=await run(early,[...detailed,listing(38,2)],{missing:true});
  const options={historyCoverage:coverage};
  const control=read([previous,full],current,options);
  for(const h of [[part,previous],[previous,part],[previous,part,part]]){
    const r=read(h,current,options);
    assert.deepEqual(r.entries,control.entries);
    assert.deepEqual(r.counts,control.counts);
    const a=get(r);
    assert.deepEqual(facts(a),withheld);
    assert.deepEqual([a.price.basis,a.price.comparison,a.price.previousListedMinor,a.price.totalDeltaMinor],
      ["terms_unknown","terms_unknown",null,null]);
    assert.equal(get(r,2).reminder,"24h");
    assert.equal(get(r,1,2).reminder,"24h");
    assert.equal(r.counts.priceDrops,coverage==="confirmed"?1:0);
  }
});

test("vetoes never select an official record, supply a baseline or change the legacy comparator",async()=>{
  const part=await run(early,detailed,{missing:true});
  const h=[part,previous],options={reportAt};
  assert.deepEqual(compareSnapshots(current,h,options),compareSnapshots(current,[previous],options));
  const r=read(h,current,{view:"official"});
  assert.deepEqual([r.baseline.date,r.selected.observedAt,r.official.observedAt],
    ["2036-02-29",current.prices.observedAt,current.prices.observedAt]);
  assert.deepEqual(facts(get(r)),withheld);
  assert.deepEqual(get(r,2),seller2);
  const none=read([previous],part,{view:"official"});
  assert.deepEqual([none.mode,none.selected,none.entries.length],["no_official",null,0]);
  const priorPart=await run(at-day,prices(10,10),{missing:true});
  const first=read([priorPart]);
  assert.deepEqual([first.baseline,first.counts.comparable,first.counts.eligible],[null,0,0]);
  const supplied=read([current,previous],part,{view:"official",checks:checks(current)});
  assert.deepEqual(supplied.entries,r.entries);
});

test("partial observations are scoped by account, both time coordinates and Beijing day",async()=>{
  const opts={missing:true,library:[1]};
  const foreign=await run(early,detailed,opts);
  foreign.scope.account="B";
  const midnight=Date.parse(expected.date+"T00:00:00+08:00");
  for(const item of [foreign,await run(early,detailed,{...opts,finish:at+5}),
    await run(at,detailed,{...opts,finish:at+4}),await run(midnight-1,detailed,{...opts,finish:midnight+1}),
    await run(at-day+hour,detailed,opts)]){
    const r=read([previous,item]);
    assert.deepEqual(r.entries,safe.entries);
  }
  const justBefore=await run(at-1,detailed,{...opts,finish:at+4});
  const entry=get(read([previous,justBefore]));
  assert.deepEqual(facts(entry),withheld);
  assert(entry.eligibility.unknown.includes("earlier_holding"));
});

test("separate partial attempts never erase one another or promote a missing price",async()=>{
  const owner=await run(early,[],{library:[1],prices:[other]});
  const terms=await run(early,detailed,{missing:true});
  const exact=await run(early,prices(39,38),{missing:true});
  const opposite=await run(early,[listing(33,1,{renewal:plan(31)})],{missing:true});
  const bare=read([previous,owner]);
  assert.deepEqual(facts(get(bare)),[-2000,"24h","unknown",true]);
  for(const h of [[owner,terms,exact,opposite],[opposite,exact,terms,owner],[exact,terms,terms,owner]]){
    const r=read([...h,previous]);
    assert.deepEqual(facts(get(r)),withheld);
    assert(get(r).eligibility.unknown.includes("earlier_holding"));
    assert.deepEqual(facts(get(r,2)),[-300,"24h","unknown",true]);
    assert.deepEqual(get(r,1,2),sibling);
    assert.equal(r.mode,"adjacent");
  }
});

test("mismatched shop, bundle, SKU, game, edition and inactive offer are not evidence against this product",async()=>{
  for(const extra of [{editionId:"deluxe"},{packageId:4},{productId:"other"},
    {expiry:iso(early)},{startsAt:iso(early+1)}]){
    const part=await run(early,[listing(39,1,{renewal:plan(30),...extra})],{missing:true});
    assert.deepEqual(read([part,previous]).entries,safe.entries);
  }
  const part=await run(early,[listing(39,9,{renewal:plan(30)})],{missing:true});
  assert.deepEqual(read([part,previous]).entries,safe.entries);
  const otherGame=await run(early,[],{prices:[row(detailed,2)]});
  const r=read([otherGame,previous]);
  assert.deepEqual(get(r),get(safe));
  assert.deepEqual(facts(get(r,1,2)),withheld);
});

test("verified seller terms survive independent malformed prices and unknown ownership",async()=>{
  const wrong=listing(39,3,{price:{currency:"USD",amount:39}});
  const gaps=[
    {prices:[row(detailed),row([wrong],2)]},
    {prices:[row(detailed),other,other]},
    {prices:[row([...detailed,wrong]),other]},
    {mapping:{"app/1":id(1),"app/2":null},missing:true},
    {copies:[{game:{id:id(2)},redeemed:true}]}
  ];
  for(const opts of gaps){
    const part=await run(early,detailed,opts);
    assert.equal(read([],part).selected.complete,false);
    const r=read([previous,part]);
    assert.deepEqual(facts(get(r)),withheld);
    assert.deepEqual(get(r,2),seller2);
    assert.deepEqual(get(r,1,2),sibling);
  }
});

test("a failed price request retains verified holding but supplies no terms or price",async()=>{
  const failed=await run(early,[],{library:[1],prices:new Response("",{status:503})});
  assert.equal(failed.status,"failed");
  const r=read([previous,failed]);
  assert.deepEqual(facts(get(r)),[-2000,"24h","unknown",true]);
  assert.deepEqual(get(r).eligibility.unknown,["earlier_holding"]);
  assert.deepEqual(get(r,1,2),sibling);
});

test("a duplicated target row or merely absent sibling does not create a veto",async()=>{
  for(const rows of [[row(detailed),row(detailed),other],[row(prices(39,38))],[other],[]]){
    const part=await run(early,[],{prices:rows});
    assert.deepEqual(read([part,previous]).entries,safe.entries);
  }
});

test("an earlier partial veto still applies to a partial retry alongside a valid shop deadline",async()=>{
  const part=await run(early,detailed,{missing:true});
  const retry=await run(at,prices(22,37),{missing:true});
  const r=read([part,previous],retry);
  assert.deepEqual([r.mode,r.baseline,r.counts.comparable,r.counts.eligible],["incomplete",null,0,0]);
  assert.deepEqual(facts(get(r)),withheld);
  assert.deepEqual(facts(get(r,2)),[null,"24h","unknown",true]);
});

test("specific identity uncertainty stays with its own listing",async()=>{
  const part=await run(early,[listing(32,1,{editionId:null})],{missing:true});
  const r=read([previous,part]);
  assert.deepEqual(facts(get(r)),withheld);
  assert.equal(get(r).price.basis,"identity_unknown");
  assert.deepEqual(get(r,2),seller2);
  assert.deepEqual(get(r,1,2),sibling);
});

test("a credible exact plan in one observation cannot cancel a different partial observation",async()=>{
  const matching=await run(early,[...detailed,listing(35)],{missing:true});
  const loss=await run(early-1,[listing(35,1,{renewal:plan(35)})],{missing:true});
  assert.deepEqual(read([matching,previous]).entries,safe.entries);
  for(const h of [[previous,loss,matching],[matching,previous,loss]]){
    const r=read(h);
    assert.deepEqual(facts(get(r)),withheld);
    assert.deepEqual(get(r,2),seller2);
  }
});

test("invalid partial counters and forged holding still fail the full codec check",async()=>{
  for(const change of [r=>r.prices.coverage.missingGames++,r=>r.ownership.byGame.set(id(1),"owned")]){
    const part=await run(early,detailed,{missing:true});
    change(part);
    assert.deepEqual(assessSnapshots(current,[previous,part],{scope,reportAt,historyCoverage:"confirmed"}),
      {status:"invalid"});
  }
});
