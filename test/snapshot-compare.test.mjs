import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {itadClient,lookup} from "../src/itad.mjs";
import {normalizeOfferBatch} from "../src/snapshot-offers.mjs";
import {collectPriceBatches} from "../src/snapshot-prices.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";

const hour=3600000,day=24*hour;
const now=Date.parse("2032-03-01T08:45:00+08:00"),reportAt=now+15*60000;
const iso=ms=>new Date(ms).toISOString();
const id=n=>"aa000000-0000-4000-8000-"+String(n).padStart(12,"0");
const price=amount=>({amount,currency:"CNY"});
const offer=(shop,amount,fields={})=>({
  shop:{id:shop},price:price(amount),regular:price(50),cut:Math.round((50-amount)*2),...fields
});
const row=(n,...deals)=>({id:id(n),deals});
const scope={account:"test-scope",source:"itad",market:"CN",currency:"CNY",group:"paid",version:1};
const env={ITAD_API_KEY:"fixture"};
function run(at,rows,extra={}){
  const gameIds=rows.map(g=>g.id);
  return {scope:{...scope},status:"complete",startedAt:iso(at-1000),finishedAt:iso(at+1000),
    list:{complete:true,gameIds,appIds:[]},mapping:new Map(),
    ownership:{complete:true,byGame:new Map(gameIds.map(k=>[k,"unowned"]))},
    prices:normalizeOfferBatch(gameIds,rows,{now:at}),...extra};
}
const single=(at,...deals)=>run(at,[row(1,...deals)]);
const compare=(today,...prior)=>compareSnapshots(today,prior,{reportAt});

// Keep the real request group, JSON decoding and two-slot scheduler. Only
// replace fetch and derive the request list independently of its responses.
async function collected(at,rows,requested=rows.map(g=>g.id)){
  const source=new Map(rows.map(g=>[g.id,g])),sizes=[];
  let active=0,peak=0;
  const api=itadClient(env,async(url,{body})=>{
    const keys=JSON.parse(body);
    sizes.push(keys.length);
    peak=Math.max(++active,peak);
    await tick();
    active--;
    return Response.json(keys.map(k=>source.get(k)).filter(Boolean).reverse());
  });
  const prices=await collectPriceBatches(requested,api,{now:at});
  assert.equal(api.group.signal.aborted,false);
  const snapshot=run(at,[],{prices,list:{complete:true,gameIds:requested,appIds:[]},
    ownership:{complete:true,byGame:new Map(requested.map(k=>[k,"unowned"]))}});
  return {snapshot,sizes,peak};
}

test("two real price collections detect a second seller's drop under an unchanged minimum",async()=>{
  const first=await collected(now-day,[row(1,offer(1,20),offer(2,30))]);
  const second=await collected(now,[row(1,offer(2,25),offer(1,20))]);
  const report=compare(second.snapshot,first.snapshot);
  assert.equal(report.mode,"adjacent");
  assert.deepEqual(report.baseline,{date:"2032-02-29",observedAt:iso(now-day),daysApart:1});
  assert.equal(report.attempt.rawOffers,2);
  const [b,a]=report.entries;
  assert.deepEqual([b.offer.shopId,b.deltaMinor,b.match,b.labels],[2,-500,"single_listing",["price_drop"]]);
  assert.deepEqual([a.status,a.unchangedDays,a.display],["unchanged",2,"compact"]);
  assert.deepEqual(report.games[0].lowest,{currentMinor:2000,previousMinor:2000,deltaMinor:0,
    shopIds:[1],previousShopIds:[1]});
  assert.deepEqual([report.counts.games,report.counts.channels,report.counts.priceDrops],[1,2,1]);
});

test("a new verified promotion has one row with all labels, restoration requires actual full price",()=>{
  const regular=offer(1,50),sale=offer(1,25);
  const report=compare(single(now,sale,sale),single(now-day,regular));
  assert.deepEqual(report.entries[0].labels,["price_drop","new_promotion"]);
  assert.equal(report.entries[0].deltaMinor,-2500);
  assert.deepEqual([report.counts.rawOffers,report.counts.offers,report.counts.changed,report.counts.newPromotions],
    [2,1,1,1]);
  assert.deepEqual(compare(single(now,regular),single(now-day,sale)).entries[0].labels,
    ["price_rise","regular_restored"]);
  assert.equal(compare(single(now),single(now-day,sale)).games[0].observedStatus,"no_offers");
  for(const yesterday of [single(now-day),single(now-day,offer(1,50,{expiry:iso(now-day)})),
    single(now-day,offer(1,50,{startsAt:iso(now)}))]){
    const result=compare(single(now,sale),yesterday);
    assert.equal(result.counts.incomparable,1);
    assert.deepEqual(result.entries[0].labels,[]);
    assert.equal(result.entries[0].deltaMinor,null);
  }
});

test("new games, shops, editions and products stay distinct from same-channel discounts",()=>{
  const prior=offer(1,50,{editionId:"base",productId:"p"});
  for(const [deal,label] of [
    [offer(2,20,{editionId:"base",productId:"p"}),"new_shop"],
    [offer(1,20,{editionId:"deluxe",productId:"p"}),"new_edition"],
    [offer(1,20,{editionId:"base",productId:"bundle"}),"new_product"]
  ]){
    const result=compare(single(now,deal),single(now-day,prior));
    assert.deepEqual(result.entries[0].labels,[label]);
    assert.equal(result.entries[0].deltaMinor,null);
    assert.equal(result.counts.newPromotions,0);
    if(label==="new_shop"){
      assert.deepEqual(result.games[0].labels,["lowest_shop_changed"]);
      assert.equal(result.games[0].lowest.deltaMinor,-3000);
    }else assert.equal(result.games[0].lowest.deltaMinor,null);
  }
  const added=compare(single(now,offer(1,20)),run(now-day,[]));
  assert.deepEqual(added.entries[0].labels,["new_game"]);
  const unknown=compare(single(now,offer(1,20)),single(now-day,prior));
  assert.equal(unknown.entries[0].reason,"identity_unknown");
});

test("changed activation, license, coupon and renewal are not a price delta",()=>{
  const base={productId:"sub",packageId:7,drm:[{id:1}],license:"intro",voucher:"FIRST",
    renewal:{period:"month",price:price(25)}};
  const next={...base,drm:[{id:2}],license:"recurring",voucher:null,
    renewal:{period:"month",price:price(30)}};
  const result=compare(single(now,offer(1,30,next)),single(now-day,offer(1,10,base)));
  assert.deepEqual(result.entries[0].labels,["activation_changed","license_changed","voucher_changed","renewal_changed"]);
  assert.equal(result.entries[0].deltaMinor,null);
  assert.equal(result.games[0].lowest.deltaMinor,null);
  assert.deepEqual([result.counts.offers,result.counts.changed,result.counts.compressed],[1,1,0]);
  const other=compare(single(now,offer(1,10,{...base,packageId:8})),single(now-day,offer(1,10,base)));
  assert.deepEqual(other.entries[0].labels,["new_product"]);
});

test("one store retains distinct same-price terms and collapses only identical observations",()=>{
  const deals=[
    offer(1,10,{productId:"A",editionId:1}),offer(1,10,{productId:"A",editionId:2}),
    offer(1,10,{productId:"A",voucher:"A"}),offer(1,10,{productId:"A",voucher:"B"}),
    ...[25,30].map(n=>offer(1,10,{productId:"A",renewal:{period:"month",price:price(n)}}))
  ];
  const report=compare(single(now,...deals,...deals),single(now-day,...deals));
  assert.deepEqual([report.counts.games,report.counts.channels,report.counts.rawOffers,report.counts.offers,
    report.counts.unchanged],[1,1,12,6,6]);
  assert(report.entries.every(e=>e.match==="product"&&e.display==="compact"));
});

test("ambiguous products cannot be paired by price, title, array position or URL",()=>{
  for(const productId of [null,"same"]){
    const deals=[10,20].map(n=>offer(1,n,{productId,url:"https://example.test/"+n}));
    const a=single(now-day,...deals),b=single(now,offer(1,5,{productId}),offer(1,25,{productId}));
    for(const r of [compare(b,a),compare(b,single(now-day,...deals.reverse()))]){
      assert.equal(r.counts.incomparable,2);
      assert(r.entries.every(e=>e.reason==="ambiguous"&&e.deltaMinor===null&&e.purchaseBlocked));
      assert.equal(r.games[0].lowest.deltaMinor,null);
    }
    assert.equal(compare(single(now,offer(1,25,{productId})),a).entries[0].reason,"ambiguous");
  }
});

test("discount corrections, rounding, vouchers and missing regular prices preserve their evidence",()=>{
  const old=single(now-day,offer(1,25,{cut:0}));
  const corrected=compare(single(now,offer(1,25)),old);
  assert.deepEqual(corrected.entries[0].labels,["discount_changed"]);
  assert.equal(corrected.entries[0].deltaMinor,0);
  assert.equal(compare(old).entries[0].discount,"conflict");
  for(const [deal,quality] of [
    [offer(1,49,{cut:99}),"conflict"],[offer(1,0,{cut:50}),"conflict"],
    [offer(1,25,{regular:null}),"unverified"],[offer(1,25,{cut:40,voucher:"SAVE"}),"voucher"]
  ]){
    const report=compare(single(now,deal),single(now-day,offer(1,50)));
    const [entry]=report.entries;
    assert.deepEqual([entry.offer.priceMinor,entry.offer.discountPercent,entry.discount],
      [deal.price.amount*100,deal.cut,quality]);
    assert(entry.purchaseBlocked);
    assert.equal(report.counts.newPromotions,0);
  }
  const rounded=offer(1,6.67,{regular:price(10),cut:33,price:{...price(6.67),amountInt:9999}});
  const report=compare(single(now,rounded),single(now-day,offer(1,10,{regular:price(10),cut:0})));
  assert.equal(report.entries[0].discount,"discounted");
  assert.equal(report.entries[0].offer.priceMinor,667);
  assert.equal(report.counts.newPromotions,1);
  const free=compare(single(now,offer(1,0)));
  assert.equal(free.entries[0].offer.license,null);
  assert(free.entries[0].purchaseBlocked);
});

test("ownership and unredeemed evidence are independent of the price and prevent compression",()=>{
  for(const owner of ["owned","unredeemed","subscription","unknown"]){
    const today=single(now,offer(1,25));
    today.ownership.byGame.set(id(1),owner);
    const report=compare(today,single(now-day,offer(1,25)));
    assert(report.entries[0].purchaseBlocked);
    assert.equal(report.counts.compressed,0);
    assert.equal(report.attempt.ownershipComplete,owner!=="unknown");
    if(owner==="unknown")assert.equal(report.mode,"incomplete");
    else assert.deepEqual(report.entries[0].labels,["ownership_changed"]);
  }
});

test("an empty lookup Map alone leaves coverage unknown, including malformed or unrelated provider keys",async()=>{
  for(const table of [{},{"app/2":id(2)},{unexpected:id(1)}]){
    const api=itadClient(env,async()=>Response.json(table));
    const mapping=await lookup([1],api);
    assert.equal(mapping.size,0);
    const result=compare(run(now,[],{mapping,list:{complete:true,appIds:[1],gameIds:[]}}),
      single(now-day,offer(1,10)));
    assert.equal(result.mode,"incomplete");
    assert.equal(result.attempt.pricesComplete,true);
    assert.equal(result.attempt.mapping.missing,1);
    assert.equal(result.official,null);
    assert.equal(result.counts.unchanged,0);
  }
  const unknown=compare(run(now,[],{list:undefined}));
  assert(unknown.attempt.gaps.includes("list_unknown"));
  assert.equal(unknown.attempt.state,"incomplete");
});

test("all Steam items explicitly unmapped is not a confirmed empty list",()=>{
  const current=run(now,[],{list:{complete:true,appIds:[1,2],gameIds:[]},mapping:new Map([[1,null],[2,null]])});
  const report=compare(current,single(now-day,offer(1,20)));
  assert.equal(report.attempt.mapping.unmapped,2);
  assert.equal(report.attempt.mapping.missing,0);
  assert.equal(report.attempt.mappingComplete,false);
  assert.equal(report.mode,"incomplete");
  assert.deepEqual(report.entries,[]);
});

test("partial mappings retain known offers without making changes or extending streaks",()=>{
  const current=single(now,offer(1,20),offer(2,15));
  current.list={complete:true,appIds:[1,2,3],gameIds:[]};
  current.mapping=new Map([[1,id(1)],[2,null],[3,"bad"]]);
  const report=compare(current,single(now-day,offer(1,20),offer(2,50)));
  assert.deepEqual(report.attempt.mapping,{requested:3,mapped:1,missing:0,unmapped:1,invalid:1});
  assert.equal(report.attempt.state,"incomplete");
  assert.equal(report.entries.length,2);
  assert(report.entries.every(e=>e.status==="observed"&&e.purchaseBlocked&&!e.labels.length));
  assert.equal(report.counts.compressed,0);
});

test("explicitly completed empty lists can establish an empty baseline",()=>{
  const empty=run(now,[]);
  const result=compare(empty,single(now-day,offer(1,20)));
  assert.equal(result.official.state,"empty");
  assert(result.attempt.complete);
  assert.deepEqual(result.entries,[]);
  assert.equal(result.counts.changed,0);
});

test("Steam and direct list duplicates share a game without equating an empty price table with empty membership",()=>{
  const current=single(now,offer(1,25));
  current.list={complete:true,appIds:[1,1,2],gameIds:[id(1),id(1).toUpperCase()]};
  current.mapping=new Map([[1,id(1).toUpperCase()],[2,id(1)]]);
  const report=compare(current);
  assert(report.attempt.complete);
  assert.equal(report.attempt.expectedGames,1);
  assert.equal(report.attempt.mapping.requested,2);
  assert.equal(report.counts.offers,1);
  const wrong=compare({...current,prices:run(now,[]).prices});
  assert(wrong.attempt.gaps.includes("price_ids_mismatch"));
  assert.equal(wrong.official,null);
  assert(compare({...current,prices:run(now,[row(2)]).prices}).attempt.gaps.includes("price_ids_mismatch"));
});

test("missing pages, unknown ownership and a failed attempt cannot establish or erase a complete day",()=>{
  const first=single(now-hour,offer(1,40)),yesterday=single(now-day,offer(1,50));
  for(const [overrides,state,gap] of [
    [{status:"running",finishedAt:null},"running","run_not_complete"],
    [{status:"failed"},"failed","run_not_complete"],
    [{list:{complete:false,appIds:[],gameIds:[id(1)]}},"incomplete","missing_pages"],
    [{ownership:{complete:false,byGame:new Map()}},"incomplete","ownership_unknown"]
  ]){
    const current={...single(now,offer(1,20)),...overrides};
    const report=compare(current,first,yesterday);
    assert.equal(report.attempt.state,state);
    assert(report.attempt.gaps.includes(gap));
    assert.equal(report.official.observedAt,iso(now-hour));
    assert.equal(report.baseline,null);
    assert.equal(report.entries[0].offer.priceMinor,2000);
    assert.deepEqual(report.entries[0].labels,[]);
  }
});

test("missing games, invalid offers and skipped batches keep valid observations outside the baseline",async()=>{
  const yesterday=single(now-day,offer(1,50));
  const partial=single(now,offer(1,20),offer(2,10.001));
  assert.deepEqual(compare(partial,yesterday).games[0].issues,["invalid_price"]);
  const requested=Array.from({length:401},(_,i)=>id(i+1));
  const rows=requested.map((gameId,i)=>row(i+1,offer(1,20)));
  const {snapshot}=await collected(now,rows.filter(r=>r.id!==id(201)),requested);
  const missing=compare(snapshot,yesterday);
  assert.equal(missing.games[200].observedStatus,"missing");
  assert.deepEqual([missing.attempt.pricesComplete,missing.counts.offers,missing.counts.changed],[false,400,0]);
  const api=itadClient(env,async(url,{body})=>{
    const part=JSON.parse(body);
    if(part[0]===id(201))return new Response(null,{status:429});
    await tick();
    return Response.json(rows.slice(0,200));
  });
  snapshot.prices=await collectPriceBatches(requested,api,{now});
  const failed=compare(snapshot,yesterday);
  assert.equal(failed.mode,"incomplete");
  assert.equal(failed.counts.offers,200);
  assert.equal(failed.games[200].observedStatus,"request_failed");
  assert.equal(failed.games[400].observedStatus,"not_requested");
  assert.equal(failed.official,null);
  assert(failed.attempt.gaps.includes("prices_incomplete"));
  const complete=await collected(now,rows,requested);
  const {batches}=complete.snapshot.prices;
  batches[1]=batches[0];
  assert.equal(compare(complete.snapshot,yesterday).attempt.pricesComplete,false);
});

test("each component of the account, source, market, currency, group and format scope must match",()=>{
  const current=single(now,offer(1,16.8));
  assert.equal(compare(current).mode,"first");
  for(const [field,value] of Object.entries({account:"another-owner",source:"gog",market:"US",currency:"USD",
    group:"giveaway",version:2})){
    const prior=single(now-day,offer(1,16));
    prior.scope[field]=value;
    if(field==="source")prior.prices.source=value;
    const result=compare(current,prior);
    assert.equal(result.mode,"scope_mismatch");
    assert.equal(result.baseline,null);
    assert.equal(result.entries[0].deltaMinor,null);
    assert.deepEqual(result.entries[0].labels,[]);
    assert(!JSON.stringify(result).includes("another-owner"));
  }
  current.prices.market="US";
  assert.equal(compare(current).attempt.state,"scope_mismatch");
  assert.equal(compare(current).official,null);
});

test("a missing or incomplete yesterday allows only a dated observation difference",()=>{
  const previous=single(now-2*day,offer(1,50),offer(2,10));
  const failed={...single(now-day,offer(1,50)),status:"failed"};
  const other=single(now-day,offer(1,20));
  other.scope.account="another-owner";
  const current=single(now,offer(1,25),offer(2,10),offer(3,20));
  const result=compare(current,failed,other,previous,single(now-4*day,offer(1,30)));
  assert.equal(result.mode,"gap");
  assert.deepEqual(result.baseline,{date:"2032-02-28",observedAt:iso(now-2*day),daysApart:2});
  assert.equal(result.entries[0].deltaMinor,-2500);
  assert.deepEqual(result.entries.flatMap(e=>e.labels),["observed_lower"]);
  assert(result.entries.every(e=>e.unchangedDays===0&&e.display!=="compact"));
  assert.deepEqual([result.counts.priceDrops,result.counts.newPromotions,result.counts.unchanged],[0,0,0]);
  assert.equal(compare(current,failed).mode,"no_complete_baseline");
});

test("Shanghai midnight separates adjacent calendar days and excludes a mixed-day collection",()=>{
  const midnight=Date.parse("2032-02-29T16:00:00Z");
  const before=single(midnight-2000,offer(1,20)),after=single(midnight+2000,offer(1,20));
  const report=compare(after,before);
  assert.equal(report.attempt.date,"2032-03-01");
  assert.equal(report.baseline.date,"2032-02-29");
  assert.equal(report.entries[0].unchangedDays,2);
  const mixed=single(midnight,offer(1,20));
  assert(compare(mixed).attempt.gaps.includes("cross_midnight"));
  assert.equal(compare(mixed).official,null);
  assert.equal(compare(after,mixed).baseline,null);
  assert.equal(compare(before).mode,"stale");
});

test("the first complete observation wins each day and only consecutive days extend streaks",()=>{
  const at=t=>single(now+t,offer(1,25));
  const latest=at(0),first=at(-hour),previous=at(-day),older=at(-2*day);
  const retry=single(now-day+hour,offer(1,5));
  const history=[retry,at(-4*day),previous,older,first,previous];
  const result=compare(latest,...history);
  assert.equal(result.official.observedAt,iso(now-hour));
  assert.equal(result.baseline.observedAt,iso(now-day));
  assert.equal(result.entries[0].unchangedDays,3);
  assert.equal(result.counts.compressed,1);
  assert.deepEqual(compare(latest,...history.reverse()),result);
  assert.equal(compare(latest,first).counts.unchanged,0);
  older.ownership.byGame.set(id(1),"owned");
  assert.equal(compare(latest,previous,older).entries[0].unchangedDays,2);
});

test("unorderable conflicting observations on one date cannot select a price by input order",()=>{
  const a=single(now-day,offer(1,30)),b=single(now-day,offer(1,40)),c=single(now,offer(1,20));
  const report=compare(c,a,b);
  assert.equal(report.mode,"no_complete_baseline");
  assert.deepEqual(compare(c,b,a),report);
  assert.equal(report.entries[0].deltaMinor,null);
  assert.equal(compare(c,a,structuredClone(a)).entries[0].deltaMinor,-1000);
  const conflicting=compare(c,single(now,offer(1,35)),a);
  assert.equal(conflicting.official,null);
  assert.equal(conflicting.mode,"ambiguous_day");
  assert(conflicting.entries[0].purchaseBlocked);
});

test("truncated tables, invalid timestamps and non-integer money do not establish a baseline",()=>{
  const reference=single(now-day,offer(1,50)),complete=single(now,offer(1,25),offer(2,10));
  for(const corrupt of [
    r=>r.prices.games[0].offers.pop(),
    r=>r.prices.games[0].offers[0].priceMinor=1.1,
    r=>r.prices.games[0].offers[0].priceMinor=Number.MAX_SAFE_INTEGER+1,
    r=>r.prices.games[0].offers[0].expiresAt="2032-02-30T00:00:00Z",
    r=>r.prices.observedAt=iso(reportAt+1),
    r=>r.finishedAt=iso(now-1)
  ]){
    const run=structuredClone(complete);
    corrupt(run);
    const result=compare(run,reference);
    assert.equal(result.attempt.complete,false);
    assert.equal(result.official,null);
    assert.equal(result.counts.newPromotions,0);
    assert(result.entries.every(e=>e.purchaseBlocked&&e.status!=="changed"));
  }
});

test("a single game with two changed variants is counted once per shop and once per game",()=>{
  const editions=(at,amount)=>single(at,...[1,2].map(editionId=>offer(1,amount,{editionId})));
  const result=compare(editions(now,25),editions(now-day,50));
  assert.deepEqual([result.counts.changedGames,result.counts.changedChannels,result.counts.changed],[1,1,2]);
  assert.equal(result.counts.newPromotions,2);
  assert(result.entries.every(e=>e.display==="highlight"));
});

test("expiry windows are open at zero, inclusive at 24 and 48 hours, accurate to one millisecond",()=>{
  const times=[-1,0,1,24*hour-1,24*hour,24*hour+1,48*hour-1,48*hour,48*hour+1];
  const deals=times.map((ms,i)=>offer(i+1,25,{expiry:iso(reportAt+ms)}));
  const result=compare(single(now,...deals),single(now-day,...deals));
  assert.deepEqual(result.entries.map(e=>e.offer.shopId),[3,4,5,6,7,8,9,1,2]);
  assert.deepEqual(result.entries.map(e=>e.urgency),["24h","24h","24h","48h","48h","48h","later",null,null]);
  assert.deepEqual(result.entries.slice(-2).map(e=>e.state),["expired_since_sample","expired_since_sample"]);
  assert(result.entries.slice(0,6).every(e=>e.display==="highlight"&&e.unchangedDays===2));
  assert.equal(result.entries[6].display,"compact");
  assert.deepEqual([result.counts.expiring24,result.counts.expiring48,result.counts.compressed],[3,3,1]);
});

test("report time rechecks starts and expiry independently of the sampling state",()=>{
  const result=compare(single(now,
    offer(1,25,{expiry:iso(now)}),
    offer(2,25,{startsAt:iso(reportAt+1),expiry:iso(reportAt+hour)}),
    offer(3,25,{startsAt:iso(reportAt),expiry:iso(reportAt+hour)}),
    offer(4,25,{startsAt:iso(reportAt-1)}),
    offer(5,25,{expiry:iso(now+1)})));
  const states=new Map(result.entries.map(e=>[e.offer.shopId,[e.state,e.urgency]]));
  assert.deepEqual(states.get(1),["expired_at_sample",null]);
  assert.deepEqual(states.get(2),["upcoming",null]);
  assert.deepEqual(states.get(3),["active","24h"]);
  assert.deepEqual(states.get(4),["active","unknown"]);
  assert.deepEqual(states.get(5),["expired_since_sample",null]);
  assert.equal(result.counts.expiring24,1);
  assert.equal(result.counts.changed,0);
  assert.deepEqual(result.games[0].lowest.shopIds,[3,4]);
});

test("a more expensive expiring offer only points to a longer, cheaper matching alternative",()=>{
  const productId="same",later=iso(reportAt+72*hour);
  const deals=[offer(1,25,{productId,expiry:iso(reportAt+hour)}),offer(2,20,{productId,expiry:later}),
    offer(3,10,{productId:"other",expiry:later}),offer(4,15,{productId,voucher:"OTHER",expiry:later})];
  const report=compare(single(now,...deals),single(now-day,...deals));
  assert.equal(report.entries[0].alternative.shopId,2);
  assert.equal(report.entries[0].display,"highlight");
  assert.equal(report.counts.compressed,3);
  assert.equal(report.counts.offers,4);
  const after=compareSnapshots(single(now,...deals),[],{reportAt:reportAt+hour});
  const expired=after.entries.find(e=>e.offer.shopId===1);
  assert.equal(expired.display,"inactive");
  assert.equal(expired.alternative.shopId,2);
  assert.equal(after.counts.expiring24,0);
});

test("the comparator requires a clock, leaves inputs intact and never depends on Date.now",t=>{
  const current=single(now,offer(1,25)),history=[single(now-day,offer(1,50))];
  const copy=structuredClone([current,history]);
  t.mock.method(Date,"now",()=>assert.fail("unexpected wall clock"));
  assert.throws(()=>compareSnapshots(current,history),/Invalid report time/);
  assert.throws(()=>compareSnapshots(current,history,{reportAt:NaN}),/Invalid report time/);
  const report=compareSnapshots(current,history,{reportAt});
  assert.deepEqual([current,history],copy);
  assert.deepEqual(compareSnapshots(current,history,{reportAt}),report);
});

test("930 games and 4180 channels compare in full despite reordered and repeated evidence",async()=>{
  const ids=Array.from({length:930},(_,i)=>id(i+1));
  const rows=ids.map((gameId,i)=>({id:gameId,deals:Array.from({length:i<460?5:4},(_,j)=>offer(j+1,15+j))}));
  const first=await collected(now-day,rows,ids);
  const next=structuredClone(rows);
  next[929].deals[3]=offer(4,17);
  const second=await collected(now,next,ids);
  for(const collection of [first,second]){
    assert.deepEqual(collection.sizes,[200,200,200,200,130]);
    assert.equal(collection.peak,2);
    assert.equal(collection.snapshot.prices.coverage.validOffers,4180);
  }
  const result=compare(second.snapshot,first.snapshot);
  assert.deepEqual([result.counts.games,result.counts.channels,result.entries.length],[930,4180,4180]);
  assert.deepEqual([result.counts.priceDrops,result.counts.compressed,result.counts.unchanged],[1,4179,4179]);
  assert.deepEqual([result.entries[0].gameId,result.entries[0].offer.shopId,result.entries[0].deltaMinor],[id(930),4,-100]);
  for(const r of next.reverse())r.deals.reverse();
  next[0].deals.push(next[0].deals[0]);
  const third=await collected(now,next,ids.slice().reverse());
  third.snapshot.prices.games.reverse();
  for(const g of third.snapshot.prices.games)g.offers.reverse();
  const reordered=compare(third.snapshot,first.snapshot,first.snapshot);
  assert.equal(reordered.counts.rawOffers,4181);
  assert.deepEqual(reordered.entries,result.entries);
  assert.deepEqual(reordered.games,result.games);
  assert.deepEqual(reordered.counts,{...result.counts,rawOffers:4181});
});

const product=(shop,amount,extra={})=>offer(shop,amount,{productId:"p",...extra});
const ending=(hours=2)=>({expiry:iso(reportAt+hours*hour)});
const atShop=(r,shop)=>r.entries.find(e=>e.offer.shopId===shop&&e.state==="active");

test("expired and announced neighbors do not hide the only live price or erase evidence",()=>{
  for(const make of [offer,product]){
    const transition=iso(now-hour),regular=make(1,50,{expiry:transition}),sale=make(1,25,{startsAt:transition});
    for(const [current,prior] of [[[regular,sale],[regular]],[[sale],[sale,regular]],[[sale,regular],[regular,sale]]]){
      const r=compare(single(now,...current),single(now-day,...prior));
      const e=atShop(r,1);
      assert.deepEqual([e.deltaMinor,r.counts.priceDrops,r.counts.newPromotions],[-2500,1,1]);
      assert.equal(r.entries.length,current.length);
      assert.equal(r.counts.channels,1);
      assert.equal(r.games[0].lowest.deltaMinor,-2500);
      if(current.length===2)assert.equal(r.entries[1].state,"expired_at_sample");
    }
    const newer=make(1,25,{startsAt:iso(reportAt)});
    const r=compare(single(now,newer,make(1,50,{expiry:iso(reportAt)})),single(now-day,regular));
    assert.equal(r.counts.newPromotions,1);
    assert.equal(r.entries[1].state,"expired_since_sample");
  }
});

test("inactive records cannot break a streak, simultaneous live conflicts still do",()=>{
  const sale=product(1,25),prior=single(now-day,sale),today=single(now,sale);
  for(const timing of [{expiry:iso(now-3*day)},{startsAt:iso(now-day)}]){
    const history=single(now-2*day,product(1,40,timing),sale);
    assert.equal(compare(today,prior,history).entries[0].unchangedDays,3);
  }
  const ambiguous=single(now-2*day,product(1,40),sale);
  assert.equal(compare(today,prior,ambiguous).entries[0].unchangedDays,2);
  assert.equal(compare(today,ambiguous).entries[0].reason,"ambiguous");
});

test("inactive evidence alone never proves a new shop, new product or regular price",()=>{
  const deal=product(1,25,ending());
  for(const inactive of [product(1,50,{startsAt:iso(now)}),product(1,50,{expiry:iso(now-day)})]){
    for(const others of [[],[product(2,40)],[product(1,40,{productId:"other"})]]){
      const r=compare(single(now,deal),single(now-day,inactive,...others));
      assert.deepEqual(r.entries[0].labels,[]);
      assert.equal(r.entries[0].deltaMinor,null);
      assert.equal(r.counts.expiring24,1);
    }
  }
});

function mapped(at,pairs,direct=[]){
  const gameIds=[...new Set([...direct,...pairs.map(([,n])=>n)])];
  return run(at,gameIds.map(n=>row(n,product(1,at===now?25:50))),{
    list:{complete:true,appIds:pairs.map(([app])=>app),gameIds:direct.map(id)},
    mapping:new Map(pairs.map(([app,n])=>[app,id(n)]))
  });
}

test("a Steam remap is not a wishlist addition, including many-to-one mappings",()=>{
  const prior=mapped(now-day,[[123,1],[124,1]]);
  for(const current of [mapped(now,[[123,2]]),mapped(now,[[124,2],[123,2]])]){
    const result=compare(current,prior);
    assert.deepEqual(result.games[0].labels,["mapping_changed"]);
    const e=result.entries[0];
    assert.deepEqual([e.status,e.reason,e.deltaMinor,e.unchangedDays,e.purchaseBlocked],
      ["incomparable","mapping_changed",null,0,true]);
    assert.equal(result.counts.priceDrops,0);
  }
});

test("a remap coexists with real additions and does not mask a stable direct listing",()=>{
  const prior=mapped(now-day,[[123,1]],[3]);
  const current=mapped(now,[[123,2],[124,4]],[3,5]);
  const r=compare(current,prior);
  assert.deepEqual(r.games.map(g=>g.labels),[["mapping_changed"],[],["new_game"],["new_game"]]);
  assert.equal(r.counts.priceDrops,1);
  for(const next of [mapped(now,[[123,2],[125,2]]),mapped(now,[[123,2]],[2])]){
    const overlap=compare(next,prior);
    assert(overlap.games[0].labels.includes("new_game"));
    assert(overlap.games[0].labels.includes("mapping_changed"));
    assert.equal(overlap.counts.priceDrops,0);
  }
  const stable=compare(mapped(now,[[123,3]],[3]),prior);
  assert(!stable.games[0].labels.includes("new_game"));
  assert.equal(stable.entries[0].deltaMinor,-2500);
  const a=mapped(now-day,[[111,1]]),b=mapped(now-day,[[222,1]]);
  assert.equal(compare(current,a,b).mode,"no_complete_baseline");
});

test("unknown terms cannot establish a change or a purchase, an explicit voucher removal can",()=>{
  for(const evidence of [{license:"permanent"},{renewal:"monthly"},{platforms:[{id:4}]},{drm:[{id:1}]}]){
    const r=compare(single(now,product(1,25)),single(now-day,product(1,40,evidence)));
    const e=r.entries[0];
    assert.deepEqual(e.labels,[]);
    assert.deepEqual([e.reason,e.purchaseBlocked,e.deltaMinor,e.display],["terms_unknown",true,null,"standard"]);
    assert.equal(e.previous.priceMinor,4000);
  }
  const prior=single(now-day,product(1,40,{voucher:"a"}));
  assert.deepEqual(compare(single(now,product(1,25,{voucher:null})),prior).entries[0].labels,["voucher_changed"]);
  const changed=compare(single(now,product(1,25,{license:"subscription"})),
    single(now-day,product(1,25,{license:"permanent"})));
  assert.deepEqual(changed.entries[0].labels,["license_changed"]);
});

test("a raw deadline is not a verified paid promotion or a ranking signal",()=>{
  const full=product(1,50,ending()),bad=product(2,49,{...ending(30),cut:99});
  const r=compare(single(now,full,bad,product(3,20,ending(40))),single(now-day,product(1,25),product(2,50)));
  assert.deepEqual([r.counts.expiring24,r.counts.expiring48,r.counts.priceDrops],[0,1,0]);
  assert.equal(r.entries[0].offer.shopId,3);
  for(const [shop,bucket] of [[1,"24h"],[2,"48h"]]){
    const e=atShop(r,shop);
    assert.deepEqual([e.urgency,e.reminder,e.display,e.purchaseBlocked],[bucket,null,"standard",true]);
    assert(e.ineligibleReason);
  }
  assert(atShop(r,1).labels.includes("regular_restored"));
  assert(!atShop(r,2).labels.includes("price_drop"));
});

test("stale, future, unlisted and foreign observations keep their clocks without alerts",()=>{
  const deal=product(1,25,ending());
  const outside=single(now,deal),mixed=single(now,deal),wrongGroup=single(now,deal);
  outside.list.gameIds=[];
  const usd=amount=>({amount,currency:"USD"});
  mixed.prices=normalizeOfferBatch([id(1)],[row(1,product(1,25,{price:usd(25),regular:usd(50),...ending()}))],
    {market:"US",currency:"USD",now});
  wrongGroup.scope.group="giveaway";
  for(const current of [single(now-day,deal),single(reportAt+hour,deal),outside,mixed,wrongGroup,
    {...single(now,deal),status:"failed"},{...single(now,deal),startedAt:iso(now-10*hour)}]){
    const r=compare(current),e=r.entries[0];
    assert.deepEqual([r.counts.expiring24,r.counts.expiring48,e.display,e.purchaseBlocked],[0,0,"standard",true]);
    assert.equal(e.urgency,"24h");
    assert.equal(e.reminder,null);
    assert(e.ineligibleReason);
    assert.equal(r.games[0].applicableLowest.currentMinor,null);
  }
});

test("missing history does not suppress a trusted expiry, partial scans never claim changes",()=>{
  const deal=product(1,25,ending());
  const foreign=single(now-day,product(1,50));
  foreign.scope.account="another";
  for(const prior of [[],[foreign],[single(now-day)],[{...single(now-day,deal),status:"failed"}]]){
    const r=compare(single(now,deal),...prior);
    assert.equal(r.entries[0].reminder,"24h");
    assert.equal(r.counts.expiring24,1);
    assert.equal(r.counts.newPromotions,0);
  }
  const current=single(now,deal);
  current.list.complete=false;
  const r=compare(current,single(now-day,product(1,50)));
  assert.deepEqual([r.mode,r.counts.expiring24,r.counts.changed,r.entries[0].purchaseBlocked],
    ["incomplete",1,0,true]);
  current.ownership.byGame.set(id(1),"unknown");
  assert.equal(compare(current).counts.expiring24,0);
});

test("an anomalous minimum remains visible but only applicable channels can replace a deal",()=>{
  const offers=[product(1,25,ending()),product(2,0,{cut:50,...ending(72)}),product(3,20,ending(96)),
    product(4,9,{regular:null,...ending(72)}),product(5,5,ending(72)),product(5,15,ending(72))];
  const current=single(now,...offers);
  const r=compare(current);
  assert.equal(atShop(r,1).alternative.shopId,3);
  assert.equal(r.games[0].lowest.currentMinor,0);
  assert.deepEqual(r.games[0].applicableLowest,{currentMinor:2000,shopIds:[3]});
  assert([2,4,5].every(shop=>atShop(r,shop).purchaseBlocked));
  const old=single(now-day,product(1,25,ending()),product(2,50),product(3,20,{license:"permanent"}));
  const blocked=compare(current,old);
  assert.equal(blocked.games[0].lowest.deltaMinor,null);
  assert.equal(blocked.counts.priceDrops,0);
  assert.equal(atShop(blocked,1).alternative,null);
  current.ownership.byGame.set(id(1),"owned");
  assert.equal(atShop(compare(current),1).alternative,null);
});

test("batch indices, exact sizes, row and offer totals must agree for every page",async()=>{
  const rows=Array.from({length:201},(_,i)=>row(i+1,product(1,25,ending())));
  const {snapshot}=await collected(now,rows);
  const prior=single(now-day,product(1,50));
  for(const mutate of [
    p=>p.batches[0].index=999,
    p=>p.batches[0].coverage.receivedGames=0,
    p=>p.batches[0].coverage.missingGames=1,
    p=>p.batches[0].coverage.requestedGames--,
    p=>p.batches[0].quarantined++,
    p=>{p.batches[0].requestedGames--;p.batches[1].requestedGames++;},
    p=>{p.batches[0].coverage.validOffers--;p.batches[1].coverage.validOffers++;},
    p=>p.batches.pop(),
    p=>delete p.coverage.failedGames
  ]){
    const bad=structuredClone(snapshot);
    mutate(bad.prices);
    const r=compare(bad,prior);
    assert.equal(r.official,null);
    assert.deepEqual([r.attempt.pricesComplete,r.counts.newPromotions,r.counts.offers,r.counts.expiring24],
      [false,0,201,0]);
  }
  const singlePage=single(now,product(1,25));
  delete singlePage.prices.coverage.invalidRows;
  assert.equal(compare(singlePage,prior).official,null);
  snapshot.prices.batches.reverse();
  snapshot.prices.games.reverse();
  assert(compare(snapshot,prior).official.complete);
  assert.equal(compare((await collected(now,[])).snapshot).official.state,"empty");
});

test("malformed nested offer fields are quarantined alongside intact siblings",()=>{
  const good=single(now,product(1,25),product(2,30));
  for(const mutate of [
    o=>o.activation={id:1},o=>o.activation=[null],o=>o.platforms=[{id:0,name:null}],
    o=>o.license=[],o=>o.renewal={period:"monthly",priceMinor:2.5},o=>o.renewal={priceMinor:2500},
    o=>o.voucher={},o=>o.editionId=[],o=>o.packageId=-1,o=>delete o.productId,o=>delete o.voucher
  ]){
    const bad=structuredClone(good),broken=bad.prices.games[0].offers[0];
    mutate(broken);
    const r=compare(bad,single(now-day,product(1,50)));
    assert.equal(r.official,null);
    assert.equal(r.counts.rawOffers,2);
    assert.deepEqual(r.games[0].quarantinedOffers,[broken]);
    assert.deepEqual(r.entries.map(e=>[e.offer.shopId,e.labels,e.purchaseBlocked]),[[2,[],true]]);
  }
});

test("field order cannot split duplicate evidence, prices, renewal terms or tied historical records",()=>{
  const terms={drm:[{id:1,name:"A"}],renewal:{period:"month",price:price(30)}};
  const prior=single(now-day,product(1,50,terms)),current=single(now,product(1,25,terms));
  const reorder=o=>Object.fromEntries(Object.entries(o).reverse());
  const copy=structuredClone(prior);
  const shuffled=o=>reorder({...o,activation:o.activation.map(reorder),renewal:reorder(o.renewal)});
  copy.prices.games[0].offers[0]=shuffled(copy.prices.games[0].offers[0]);
  assert.equal(compare(current,prior,copy).counts.newPromotions,1);
  assert.equal(compare(current,copy).entries[0].deltaMinor,-2500);
  const offers=current.prices.games[0].offers;
  offers.push(shuffled(offers[0]));
  current.prices.coverage.validOffers++;
  const r=compare(current,copy,prior);
  assert.deepEqual([r.counts.rawOffers,r.counts.offers,r.counts.newPromotions],[2,1,1]);
  assert.deepEqual(compare(current,prior,copy),r);
});

const officialReport=(current,...prior)=>compareSnapshots(current,prior,{reportAt,view:"official"});

test("the official view uses the first complete price even when a retry returns to yesterday's price",()=>{
  const history=[single(now-day,product(1,25)),single(now-2*day,product(1,25))];
  const first=single(now-hour,product(1,40)),retry=single(now,product(1,25));
  const attempt=compare(retry,first,...history),report=officialReport(retry,first,...history);
  assert.deepEqual([report.entries[0].offer.priceMinor,report.entries[0].deltaMinor,report.counts.compressed],
    [4000,1500,0]);
  assert.deepEqual(report.entries[0].labels,["price_rise"]);
  assert.deepEqual([report.view,report.selected.observedAt,report.attempt.observedAt],["official",iso(now-hour),iso(now)]);
  assert.deepEqual([attempt.view,attempt.selected.observedAt,attempt.entries[0].offer.priceMinor],
    ["attempt",iso(now),2500]);
  assert.deepEqual([attempt.entries[0].unchangedDays,attempt.counts.compressed],[0,0]);
  const same=single(now-hour,product(1,25));
  for(const r of [compare(retry,same,...history),officialReport(retry,same,...history)]){
    assert.equal(r.entries[0].unchangedDays,3);
    assert.equal(r.counts.compressed,1);
  }
});

test("failed retries keep their own evidence without changing the official price or count",()=>{
  const first=single(now-hour,product(1,25)),prior=single(now-day,product(1,50));
  const failed={...single(now,product(1,10)),status:"failed"};
  const report=officialReport(failed,prior,first);
  assert.deepEqual([report.entries[0].offer.priceMinor,report.attempt.state,report.counts.newPromotions],[2500,"failed",1]);
  assert.equal(report.selected.observedAt,first.prices.observedAt);
  assert.deepEqual(report.entries,compare(first,prior).entries);
  const attempt=compare(failed,prior,first);
  assert.deepEqual([attempt.entries[0].offer.priceMinor,attempt.mode,attempt.counts.newPromotions],[1000,"failed",0]);
  const missing=officialReport(failed,prior);
  assert.equal(missing.selected,null);
  assert.deepEqual(missing.entries,[]);
});

test("an exact same-time conflict must never select an official view or raise reminders",()=>{
  const a=single(now,product(1,25,ending())),b=single(now,product(1,20,ending()));
  for(const report of [officialReport(a,b),officialReport(b,a)]){
    assert.equal(report.official,null);
    assert.equal(report.selected,null);
    assert.deepEqual(report.entries,[]);
    assert.equal(report.mode,"ambiguous_day");
  }
  assert.equal(compare(a,b).counts.expiring24,0);
  assert.throws(()=>compareSnapshots(a,[],{reportAt,view:"last"}),/view/);
});

test("partial list coverage cannot make a previous Beijing day's observation current",()=>{
  const current=single(now-day,product(1,25,ending()));
  current.list.complete=false;
  const r=compare(current);
  assert.equal(r.mode,"incomplete");
  assert.deepEqual([r.counts.expiring24,r.entries[0].display,r.entries[0].ineligibleReason],[0,"standard","stale"]);
  assert.equal(r.entries[0].urgency,"24h");
});

test("single-batch status contradictions and duplicate stored games retain diagnostic evidence only",()=>{
  const prior=single(now-day,product(1,50));
  for(const corrupt of [
    p=>p.coverage.failedGames=1,
    p=>p.games[0].status="inactive_only",
    p=>p.games[0].status="no_discount"
  ]){
    const current=single(now,product(1,25,ending()));
    corrupt(current.prices);
    const r=compare(current,prior);
    assert.equal(r.official,null);
    assert.deepEqual([r.counts.offers,r.counts.priceDrops,r.counts.expiring24],[1,0,0]);
  }
  const twice=single(now,product(1,25,ending()));
  twice.prices.games.push(single(now,product(2,15)).prices.games[0]);
  const r=compare(twice,prior);
  assert.equal(r.official,null);
  assert.deepEqual(r.entries.map(e=>e.offer.shopId),[1,2]);
  assert(r.entries.every(e=>e.purchaseBlocked&&e.display==="standard"));
});

const monthly=amount=>({period:"month",price:price(amount)});

for(const [field,known,partial] of [
  ["drm",[{id:10,name:"Steam"}],[{name:"Steam"}]],
  ["platforms",[{id:20,name:"Windows"}],[{name:"Windows"}]],
  ["renewal",monthly(30),"month"]
]){
  test(field+" losing or regaining evidence cannot verify a term change, expiry or price delta",async()=>{
    for(const [before,after] of [[known,partial],[partial,known]]){
      const yesterday=await collected(now-day,[row(1,product(1,50,{[field]:before}))]);
      const today=await collected(now,[row(1,product(1,25,{[field]:after,...ending(1)}))]);
      const r=officialReport(today.snapshot,yesterday.snapshot),e=r.entries[0];
      assert.equal(r.mode,"adjacent");
      assert.deepEqual(e.previous,yesterday.snapshot.prices.games[0].offers[0]);
      assert.deepEqual(e.offer,today.snapshot.prices.games[0].offers[0]);
      assert.deepEqual([e.reason,e.labels,e.deltaMinor,e.unchangedDays],["terms_unknown",[],null,0]);
      assert.deepEqual([e.urgency,e.reminder,e.display,e.purchaseBlocked],["24h",null,"standard",true]);
      assert.deepEqual([r.counts.changedGames,r.counts.newPromotions,r.counts.priceDrops,r.counts.expiring24],[0,0,0,0]);
      assert.equal(r.games[0].lowest.deltaMinor,null);
      assert.equal(r.games[0].applicableLowest.currentMinor,null);
    }
  });
}

test("mixed platform arrays compare by ID and preserve unresolved names without relying on order",()=>{
  for(const field of ["drm","platforms"]){
    const quote=(at,items)=>single(at,product(1,25,{[field]:items}));
    const a={id:10,name:"A"},b={id:20,name:"B"},weak={name:"C"};
    const first=quote(now-day,[a,b,weak]);
    const renamed=quote(now,[weak,{id:20,name:"local B"},{id:10,name:"local A"}]);
    assert.equal(compare(renamed,first).entries[0].unchangedDays,2);
    for(const items of [[b,weak,{name:"A"}],[{name:"B"},weak,{id:10,name:"renamed"}]]){
      const e=compare(quote(now,items),first).entries[0];
      assert.deepEqual([e.reason,e.labels,e.unchangedDays,e.purchaseBlocked],["terms_unknown",[],0,true]);
    }
    const different=compare(quote(now,[weak,{id:30,name:"B"},a]),first);
    assert.deepEqual(different.entries[0].labels,[field==="drm"?"activation_changed":"platforms_changed"]);
  }
});

test("known IDs, renewal amount and voucher changes remain distinct from missing data",()=>{
  const base={drm:[{id:1}],platforms:[{id:2}],renewal:monthly(30),voucher:"FIRST"};
  const prior=single(now-day,product(1,45,base));
  for(const voucher of ["SECOND",null]){
    const fields={drm:[{id:3}],platforms:[{id:4}],renewal:monthly(32),voucher};
    const e=compare(single(now,product(1,25,fields)),prior).entries[0];
    assert.deepEqual(e.labels,["activation_changed","platforms_changed","voucher_changed","renewal_changed"]);
    assert.equal(e.deltaMinor,null);
  }
  const plain=compare(single(now,offer(1,25)),single(now-day,offer(1,30)));
  assert.equal(plain.entries[0].deltaMinor,-500);
});

test("partial terms cannot supply a replacement even if current prices look compatible",()=>{
  const sparse={drm:[{name:"Store"}]},known={drm:[{name:"Store",id:3}]};
  const a=product(1,25,{...sparse,...ending(1)});
  const r=compare(single(now,a,product(2,20,{...sparse,...ending(72)})),
    single(now-day,a,product(2,30,known)));
  assert.equal(atShop(r,2).reason,"terms_unknown");
  assert.equal(atShop(r,1).alternative,null);
  assert.equal(atShop(r,1).lowerObservation,undefined);
  assert.deepEqual(r.games[0].applicableLowest,{currentMinor:2500,shopIds:[1]});
});

test("a partial discount at zero without a regular price cannot drive either side of a comparison",async()=>{
  const zero=product(1,0,{regular:null,cut:50,...ending(1)}),paid=product(1,25,ending(1));
  for(const distance of [1,2]){
    for(const [before,after] of [[paid,zero],[zero,paid]]){
      const a=await collected(now-distance*day,[row(1,before)]);
      const b=await collected(now,[row(1,after)]);
      const r=officialReport(b.snapshot,a.snapshot),e=r.entries[0];
      assert.equal(r.mode,distance===1?"adjacent":"gap");
      assert.deepEqual([e.labels,e.deltaMinor,e.reason,r.games[0].lowest.deltaMinor],[[],null,"conflicting_discount",null]);
      assert.deepEqual([r.counts.priceDrops,r.counts.newPromotions,r.counts.changedChannels],[0,0,0]);
      const raw=after===zero?e.offer:e.previous;
      assert.deepEqual([raw.priceMinor,raw.regularMinor,raw.discountPercent],[0,null,50]);
      if(after===zero){
        assert.deepEqual([e.discount,e.reminder,e.purchaseBlocked,e.display],["conflict",null,true,"standard"]);
        assert.equal(r.games[0].lowest.currentMinor,0);
        assert.equal(r.games[0].applicableLowest.currentMinor,null);
      }
    }
  }
});

test("verified free offers and nonzero observations without regular prices remain visible",()=>{
  const yesterday=single(now-day,product(1,25));
  const free=compare(single(now,product(1,0,ending(1))),yesterday);
  const e=free.entries[0];
  assert.deepEqual([e.offer.priceMinor,e.discount,e.offer.license,e.purchaseBlocked,e.reminder],
    [0,"discounted",null,true,null]);
  const current=single(now,product(1,20,{regular:null}));
  const observed=compare(current,single(now-day,product(1,25,{regular:null})));
  assert.deepEqual([observed.entries[0].deltaMinor,observed.games[0].lowest.deltaMinor],[-500,-500]);
  assert.deepEqual([observed.counts.priceDrops,observed.counts.newPromotions],[1,0]);
});

test("a conflicting or ambiguous seller joining or leaving a tie never changes the verified shop set",async()=>{
  const a=product(1,25);
  for(const invalid of [[product(2,25,{cut:99})],[product(2,25),product(2,30)]]){
    for(const joins of [true,false]){
      const stores=bad=>[row(1,a,...(bad?invalid:[product(2,40)]))];
      const prior=await collected(now-day,stores(!joins)),today=await collected(now,stores(joins));
      const r=officialReport(today.snapshot,prior.snapshot),g=r.games[0];
      assert.deepEqual(g.labels,[]);
      assert.deepEqual([g.lowest.shopIds,g.lowest.previousShopIds],joins?[[1,2],[1]]:[[1],[1,2]]);
      assert.equal(g.lowest.deltaMinor,0);
      assert.deepEqual([r.counts.changedGames,r.counts.changedChannels,r.counts.priceDrops],[0,0,0]);
      assert.deepEqual(g.applicableLowest,{currentMinor:2500,shopIds:[1]});
    }
  }
});

test("real tied sellers change in either direction, and a non-minimum drop remains observable",()=>{
  const sample=(time,b)=>single(time,product(2,b),product(1,25),product(3,25,{cut:99}));
  for(const [before,after] of [[40,25],[25,40],[40,30]]){
    const r=compare(sample(now,after),sample(now-day,before));
    assert.deepEqual(r.games[0].labels,after===30?[]:["lowest_shop_changed"]);
    assert.equal(atShop(r,2).deltaMinor,(after-before)*100);
    assert.deepEqual([r.counts.changedChannels,r.counts.priceDrops],[1,Number(after<before)]);
  }
  const anomalous=compare(single(now,product(2,10,{cut:99}),product(1,25)),
    single(now-day,product(1,25),product(2,40)));
  assert.deepEqual([anomalous.games[0].labels,anomalous.games[0].lowest.deltaMinor,anomalous.counts.changedGames],[[],null,0]);
  assert.deepEqual(anomalous.games[0].applicableLowest,{currentMinor:2500,shopIds:[1]});
});

test("a localized missing row or unknown owner leaves only the independently verified expiry in the attempt",async()=>{
  const rows=[row(1,product(1,25,ending(1))),row(2,product(2,30,ending(1)))],ids=rows.map(g=>g.id);
  for(const missing of [true,false]){
    const available=missing?rows.slice(0,1):rows;
    const one=run(now,rows,{prices:normalizeOfferBatch(ids,available,{now})});
    const {snapshot}=await collected(now,available,ids);
    for(const sample of [one,snapshot]){
      if(!missing)sample.ownership.byGame.set(id(2),"unknown");
      const prior=single(now-day,product(1,50));
      const r=compare(sample,prior),a=atShop(r,1);
      assert.equal(r.mode,"incomplete");
      assert.deepEqual(r.attempt.gaps,[missing?"prices_incomplete":"ownership_unknown"]);
      assert.deepEqual([r.official,r.baseline,r.counts.changedGames,r.counts.newPromotions],[null,null,0,0]);
      assert.deepEqual([a.urgency,a.reminder,a.display,r.counts.expiring24],["24h","24h","highlight",1]);
      assert(r.entries.every(e=>e.purchaseBlocked&&e.alternative===null));
      assert(r.games.every(g=>g.applicableLowest.currentMinor===null));
      if(!missing)assert.equal(atShop(r,2).reminder,null);
      const official=officialReport(sample,prior);
      assert.deepEqual([official.mode,official.selected,official.entries],["no_official",null,[]]);
    }
  }
});

test("localized gaps cannot excuse a failed owner source, inconsistent coverage or a provider failure",async()=>{
  const a=row(1,product(1,25,ending(1))),ids=[id(1),id(2)];
  const {snapshot}=await collected(now,[a],ids);
  for(const corrupt of [
    s=>s.ownership.complete=false,
    s=>s.ownership.byGame.set(id(1),"unknown"),
    s=>s.prices.batches[0].index=999,
    s=>s.prices.batches[0].coverage.receivedGames=0,
    s=>s.prices.batches[0].status="complete",
    s=>s.prices.coverage.missingGames=0,
    s=>s.prices.coverage.validOffers++,
    s=>s.prices.pricesComplete=true,
    s=>s.prices.games[1].status="request_failed",
    s=>s.prices.error={code:"timeout"},
    s=>s.prices.market="US"
  ]){
    const sample=structuredClone(snapshot);
    corrupt(sample);
    const r=compare(sample);
    assert.equal(r.official,null);
    assert.equal(r.counts.expiring24,0);
    assert(r.entries[0].ineligibleReason);
    assert(r.entries[0].purchaseBlocked);
  }
  const whole=run(now,[a,row(2,product(2,30))]);
  whole.ownership.byGame.set(id(2),"unknown");
  whole.ownership.complete=false;
  assert.equal(compare(whole).counts.expiring24,0);
});

test("a later page's missing game does not suppress a trusted first page or bypass page totals",async()=>{
  const ids=Array.from({length:201},(_,i)=>id(i+1));
  const rows=ids.slice(0,200).map((_,i)=>row(i+1,product(1,25,i===0?ending(1):{})));
  const {snapshot,sizes}=await collected(now,rows,ids);
  assert.deepEqual(sizes,[200,1]);
  const partial=compare(snapshot);
  assert.deepEqual([partial.counts.offers,partial.counts.expiring24,partial.official],[200,1,null]);
  snapshot.prices.batches[1].coverage.missingGames=0;
  assert.equal(compare(snapshot).counts.expiring24,0);
});

test("a currently cheaper shop with inactive history is shown separately from a verified replacement",()=>{
  const a=product(1,25,ending(1)),b=product(2,20,ending(72)),today=single(now,a,b);
  const unseen=officialReport(today,single(now-day,a));
  assert.equal(atShop(unseen,1).alternative.shopId,2);
  assert.equal(unseen.games[0].applicableLowest.currentMinor,2000);
  const before=single(now-day,a,product(2,35,ending(-26)));
  const r=officialReport(today,before),other=atShop(r,2);
  assert.deepEqual([other.reason,other.purchaseBlocked,other.deltaMinor,other.labels],["previous_inactive",true,null,[]]);
  assert.equal(atShop(r,1).alternative,null);
  assert.deepEqual(atShop(r,1).lowerObservation,{shopId:2,priceMinor:2000,reason:"previous_inactive",purchaseBlocked:true});
  assert.deepEqual([r.games[0].lowest.currentMinor,r.games[0].applicableLowest.currentMinor],[2000,2500]);
  assert.deepEqual([r.counts.priceDrops,r.counts.newPromotions],[0,0]);
  for(const candidate of [product(2,20,{...ending(72),cut:99}),product(2,20,{...ending(72),license:"intro"}),
    product(2,20,{...ending(72),productId:"another"}),product(2,20,ending(0.5))]){
    const entry=atShop(officialReport(single(now,a,candidate),before),1);
    assert.equal(entry.alternative,null);
    assert.equal(entry.lowerObservation,undefined);
  }
  today.ownership.byGame.set(id(1),"owned");
  assert.equal(atShop(officialReport(today,before),1).lowerObservation,undefined);
});

for(const gap of ["missing price","unknown owner","page","mapping","combined"]){
  test("a sibling's "+gap+" gap cannot turn lost terms into a trusted expiry",async()=>{
    for(const [known,sparse] of [
      [{drm:[{id:1,name:"A"}]},{drm:[{name:"A"}]}],
      [{platforms:[{id:2,name:"B"}]},{platforms:[{name:"B"}]}],
      [{renewal:monthly(30)},{renewal:"month"}],[{license:"permanent"},{}]
    ]){
      const sale=product(1,25,{...ending(1),...sparse});
      const items=[row(1,sale),row(2,product(2,30))];
      const {snapshot}=await collected(now,["missing price","combined"].includes(gap)?items.slice(0,1):items,[id(1),id(2)]);
      if(["unknown owner","combined"].includes(gap))snapshot.ownership.byGame.set(id(2),"unknown");
      if(["page","combined"].includes(gap))snapshot.list.complete=false;
      if(["mapping","combined"].includes(gap))snapshot.list.appIds=[10];
      const history=single(now-day,product(1,50,known));
      const r=compare(snapshot,history),e=atShop(r,1);
      assert.deepEqual([e.urgency,e.reminder,e.ineligibleReason,e.display],["24h",null,"terms_unknown","standard"]);
      assert.deepEqual([r.mode,r.baseline,r.official,r.counts.changedGames,r.counts.expiring24],["incomplete",null,null,0,0]);
      assert.deepEqual([e.labels,e.previous,e.deltaMinor,e.unchangedDays,e.purchaseBlocked,e.alternative],[[],undefined,null,0,true,null]);
      assert.equal(r.games[0].applicableLowest.currentMinor,null);
      assert.equal(officialReport(snapshot,history).mode,"no_official");
      assert.equal(compare(snapshot,single(now-day,product(1,50,sparse))).counts.expiring24,1);
    }
  });
}

test("uncertain history cannot veto a verified observation during a partial scan",()=>{
  const current=single(now,product(1,25,ending(1)));
  current.list.complete=false;
  const regular=product(1,50,{license:"permanent"}),prior=single(now-day,regular);
  const conflict=single(now-day,product(1,25));
  const foreign={...prior,scope:{...scope,account:"other"}};
  for(const history of [[],[foreign],[{...prior,status:"failed"}],[prior,conflict],[conflict,prior],
    [single(now-day,regular,product(1,20,{license:"permanent"}))],
    [single(now-day,{...regular,productId:"other"})],
    [single(now-day,product(1,10,{license:"permanent",cut:99}))]]){
    const r=compare(current,...history);
    assert.equal(atShop(r,1).reminder,"24h");
    assert.equal(r.baseline,null);
    assert.equal(r.counts.changed,0);
  }
});

test("changing only the credibility of a tied seller is not a confirmed change of store",()=>{
  const tie=[product(1,25),product(2,25)],conflict=[...tie,product(2,30)];
  for(const [before,after] of [[tie,conflict],[conflict,tie]]){
    const r=compare(single(now,...after),single(now-day,...before)),g=r.games[0];
    assert(!g.labels.includes("lowest_shop_changed"));
    assert.equal(g.lowestEligibilityChanged,true);
    assert.deepEqual([g.lowest.deltaMinor,r.counts.priceDrops,r.counts.changedChannels],[0,0,0]);
  }
});

test("missing identity is not cured by another game's price, ownership, page or mapping gap",async()=>{
  for(const fields of [{productId:"p"},{editionId:7},{packageId:8},{productId:"p",packageId:8}]){
    const today=offer(1,25,{...ending(),...(fields.productId&&fields.packageId?{productId:"p"}:{})});
    const prior=single(now-day,offer(1,50,fields));
    assert.equal(compare(single(now,today),prior).entries[0].reason,"identity_unknown");
    for(const gap of ["price","owner","mapping","page","combined"]){
      const rows=[row(1,today),row(2,offer(2,25))];
      const {snapshot}=await collected(now,gap==="price"||gap==="combined"?rows.slice(0,1):rows,[id(1),id(2)]);
      if(gap==="owner"||gap==="combined")snapshot.ownership.byGame.set(id(2),"unknown");
      if(gap==="mapping"||gap==="combined"){
        snapshot.list.appIds=[10];
        snapshot.mapping.set(10,null);
      }
      if(gap==="page"||gap==="combined")snapshot.list.complete=false;
      const r=compare(snapshot,prior),e=atShop(r,1);
      assert.deepEqual([r.mode,r.baseline,r.counts.expiring24,r.counts.priceDrops,r.counts.changedGames],
        ["incomplete",null,0,0,0]);
      assert.deepEqual([e.urgency,e.ineligibleReason,e.reminder,e.display,e.purchaseBlocked],
        ["24h","identity_unknown",null,"standard",true]);
      assert.deepEqual([e.labels,e.deltaMinor,e.previous,e.unchangedDays,e.alternative],[[],null,undefined,0,null]);
      assert.equal(r.games[0].applicableLowest.currentMinor,null);
      assert.equal(officialReport(snapshot,prior).selected,null);
    }
  }
});

test("an ordinary expiry survives absent, unrelated, inactive or conflicting identity evidence",()=>{
  const current=single(now,offer(1,25,ending()));
  current.list.complete=false;
  const prior=single(now-day,product(1,50)),other=single(now-day,product(1,40));
  for(const history of [[],[{...prior,status:"failed"}],[{...prior,scope:{...scope,account:"unrelated"}}],
    [prior,other],[other,prior],[single(now-day,offer(1,50))],[single(now-day,product(2,50))],
    [single(now-day,product(1,50,ending(-26)))],[single(now-day,product(1,20,{cut:99}))],
    [single(now-day,product(1,25),product(1,40))]]){
    const r=compare(current,...history);
    assert.deepEqual([r.baseline,r.entries[0].reminder,r.entries[0].purchaseBlocked],[null,"24h",true]);
  }
  const distinct=single(now,product(1,25,{...ending(),productId:"other"}));
  distinct.list.complete=false;
  assert.equal(compare(distinct,prior).entries[0].reminder,"24h");
});

test("partial scans reject a pure App remap, while independent wishlist evidence still allows observation",()=>{
  const prior=mapped(now-day,[[100,1],[101,1]]);
  function current(pairs,direct=[]){
    const snapshot=mapped(now,pairs,direct);
    snapshot.prices=normalizeOfferBatch([id(2)],[row(2,product(1,25,ending()))],{now});
    snapshot.list.appIds.push(102);
    snapshot.mapping.set(102,null);
    return snapshot;
  }
  for(const pairs of [[[100,2]],[[100,2],[101,2]]]){
    const r=compare(current(pairs),prior),e=r.entries[0];
    assert.deepEqual([r.mode,r.baseline,r.games[0].labels,e.urgency,e.reminder,e.ineligibleReason],
      ["incomplete",null,[],"24h",null,"mapping_changed"]);
    assert.deepEqual([e.deltaMinor,e.purchaseBlocked,e.labels,r.counts.changedGames],[null,true,[],0]);
  }
  for(const run of [current([[100,2]],[2]),current([[100,2],[103,2]]),current([[103,2]])]){
    const r=compare(run,prior);
    assert.deepEqual([r.entries[0].reminder,r.entries[0].purchaseBlocked,r.baseline],["24h",true,null]);
  }
  const remap=current([[100,2]]);
  for(const history of [[],[mapped(now-day,[[100,1]],[2])],[{...prior,status:"failed"}],
    [{...prior,scope:{...scope,account:"other"}}],[prior,mapped(now-day,[[100,3]])]]){
    assert.equal(compare(remap,...history).entries[0].reminder,"24h");
  }
});

for(const [field,known,sparse,reason] of [
  ["product",{productId:"p"},{productId:null},"identity_unknown"],
  ["edition",{editionId:"deluxe"},{},"identity_unknown"],
  ["package",{packageId:2},{},"identity_unknown"],
  ["activation",{drm:[{id:1}]},{},"terms_unknown"],
  ["platform",{platforms:[{id:2}]},{},"terms_unknown"],
  ["licence",{license:"permanent"},{},"terms_unknown"],
  ["renewal",{renewal:"month"},{},"terms_unknown"],
  ["activation ID",{drm:[{id:1,name:"A"}]},{drm:[{name:"A"}]},"terms_unknown"],
  ["platform ID",{platforms:[{id:2,name:"B"}]},{platforms:[{name:"B"}]},"terms_unknown"],
  ["renewal amount",{renewal:monthly(40)},{renewal:"month"},"terms_unknown"]
]){
  test("a retry losing "+field+" cannot turn yesterday's sparse evidence into a bargain",()=>{
    const sample=(at,amount,details)=>single(at,product(1,amount,{...ending(),...details}));
    const prior=sample(now-day,40,sparse),first=sample(now-hour,40,known),retry=sample(now,25,sparse);
    const expected=officialReport(retry,prior,first);
    assert.deepEqual([expected.selected.observedAt,expected.entries[0].offer.priceMinor,expected.entries[0].reason],
      [iso(now-hour),4000,reason]);
    for(const history of [[prior,first],[first,prior]]){
      assert.deepEqual(officialReport(retry,...history),expected);
      const r=compare(retry,...history),e=r.entries[0],g=r.games[0],c=r.counts;
      assert.deepEqual([r.baseline.observedAt,e.offer.priceMinor,e.urgency,g.lowest.currentMinor,g.lowest.previousMinor],
        [iso(now-day),2500,"24h",2500,4000]);
      assert.deepEqual([e.reason,e.labels,e.deltaMinor,e.unchangedDays,e.display,e.reminder,e.purchaseBlocked,e.alternative],
        [reason,[],null,0,"standard",null,true,null]);
      assert.deepEqual([g.labels,g.lowest.deltaMinor,g.applicableLowest],[[],null,{currentMinor:null,shopIds:[]}]);
      assert.deepEqual([c.changed,c.changedChannels,c.changedGames,c.compressed,c.priceDrops,c.newPromotions,c.expiring24],
        [0,0,0,0,0,0,0]);
    }
    const unchanged=compare(sample(now,40,sparse),first,prior);
    assert.deepEqual([unchanged.entries[0].deltaMinor,unchanged.entries[0].unchangedDays,unchanged.counts.compressed],
      [null,0,0]);
  });
}

test("no baseline: the first sample can veto one reminder without promoting or suppressing a stable sibling",async()=>{
  const first=single(now-hour,product(1,40),product(2,40));
  for(const gap of ["none","price","mapping","owner","page"]){
    const a=row(1,offer(1,25,ending()),product(2,30,ending(36)));
    const {snapshot}=await collected(now,gap==="price"?[a]:[a,row(2)],[id(1),id(2)]);
    if(gap==="owner")snapshot.ownership.byGame.set(id(2),"unknown");
    if(gap==="mapping")snapshot.list.appIds=[10];
    if(gap==="page")snapshot.list.complete=false;
    const r=compare(snapshot,first),lost=atShop(r,1),stable=atShop(r,2);
    assert.deepEqual([r.baseline,lost.urgency,lost.reminder,lost.purchaseBlocked,lost.deltaMinor], [null,"24h",null,true,null]);
    assert.deepEqual([stable.reminder,stable.purchaseBlocked,stable.deltaMinor,r.counts.expiring24,r.counts.expiring48],
      ["48h",gap!=="none",null,0,1]);
    assert.equal(r.games[0].applicableLowest.currentMinor,gap==="none"?3000:null);
  }
});

test("a partial retry respects both yesterday and the first complete sample, even when they rule out different shops",()=>{
  const prior=single(now-day,product(1,40),product(2,40,{license:"permanent"}));
  const first=single(now-hour,product(1,40,{editionId:1}),product(2,40));
  const current=single(now,product(1,25,ending()),product(2,25,ending()));
  current.list.complete=false;
  const r=compare(current,prior,first);
  assert.deepEqual([r.baseline,atShop(r,1).ineligibleReason,atShop(r,2).ineligibleReason,r.counts.expiring24],
    [null,"identity_unknown","terms_unknown",0]);
});

test("only the same App changing targets cannot prove a new wish, a direct wish or independent App can",()=>{
  const first=mapped(now-hour,[[100,1]]),prior=run(now-day,[]);
  for(const [pairs,direct,independent] of [[[[100,2]],[],false],[[[100,2]],[2],true],[[[100,2],[101,2]],[],true]]){
    const current=mapped(now,pairs,direct);
    current.prices=normalizeOfferBatch([id(2)],[row(2,product(1,25,ending()))],{now});
    for(const history of [[first],[first,prior],[prior,first]]){
      const r=compare(current,...history),e=r.entries[0];
      assert.deepEqual([e.reminder,e.purchaseBlocked,r.games[0].applicableLowest.currentMinor,e.deltaMinor],
        [independent?"24h":null,!independent,independent?2500:null,null]);
      assert.equal(r.games[0].labels.includes("new_game"),independent&&history.length===2);
      assert.equal(e.labels.includes("new_game"),independent&&history.length===2);
      assert.equal(officialReport(current,...history).entries[0].gameId,id(1));
    }
  }
});

test("a stable retry uses yesterday even without product IDs, and a price-only retry cannot create a day",()=>{
  for(const make of [offer,product]){
    const prior=single(now-day,make(1,40,ending())),first=single(now-hour,make(1,35,ending()));
    const current=single(now,make(1,25,ending()));
    const r=compare(current,first,prior),o=officialReport(current,prior,first);
    assert.deepEqual([atShop(r,1).deltaMinor,r.games[0].lowest.deltaMinor,atShop(o,1).deltaMinor],[-1500,-1500,-500]);
    const alone=compare(current,first);
    assert.deepEqual([alone.baseline,alone.games[0].lowest.deltaMinor,alone.counts.priceDrops,atShop(alone,1).reminder],
      [null,null,0,"24h"]);
    assert.deepEqual(compare(first,current,prior).entries,o.entries);
  }
});

test("only a trustworthy earlier observation can rule out a retry, evaluated at its own sample time",()=>{
  const prior=single(now-day,product(1,40)),current=single(now,product(1,25,ending()));
  const listing=product(1,40,{packageId:1}),first=single(now-hour,listing);
  for(const other of [{...first,status:"failed"},{...first,scope:{...scope,account:"foreign"}},
    {...first,finishedAt:iso(now-2*hour)},single(now-hour,{...listing,expiry:iso(now-hour)}),
    single(now-hour,{...listing,startsAt:iso(now)}),single(now-hour,{...listing,cut:90}),
    single(now-hour,listing,product(1,30,{packageId:1})),single(now-hour,{...listing,productId:"distinct"}),
    single(now-hour,product(2,40,{packageId:1})),run(now-hour,[row(2,listing)])]){
    const e=atShop(compare(current,prior,other),1);
    assert.deepEqual([e.reminder,e.deltaMinor,e.purchaseBlocked],["24h",-1500,false]);
  }
  const ended=single(now-hour,{...listing,expiry:iso(now-1)});
  assert.equal(atShop(compare(current,prior,ended),1).ineligibleReason,"identity_unknown");
  const partial={...current,list:{...current.list,complete:false}};
  for(const future of [single(now+1,listing),single(now,listing),{...first,finishedAt:iso(now+2000)}])
    assert.equal(atShop(compare(partial,future),1).reminder,"24h");
});

test("losing terms at one tied shop leaves the other shop's real drop and eligible minimum intact",()=>{
  const prior=single(now-day,product(1,40),product(2,40)),first=single(now-hour,product(1,40,{license:"key"}),product(2,40));
  const r=compare(single(now,product(1,25,ending()),product(2,25,ending())),prior,first);
  const g=r.games[0];
  assert.deepEqual([g.lowest.shopIds,g.lowest.deltaMinor,g.applicableLowest,g.labels],[[1,2],-1500,{currentMinor:2500,shopIds:[2]},[]]);
  assert.deepEqual([atShop(r,1).deltaMinor,atShop(r,2).deltaMinor,r.counts.priceDrops,r.counts.expiring24,r.counts.changedChannels],
    [null,-1500,1,1,1]);
});

test("a retry with missing terms cannot give or receive a replacement recommendation",()=>{
  const prior=single(now-day,product(1,40),product(2,40));
  for(const expiring of [ending(),{expiry:iso(now+1000)}]){
    const current=single(now,product(1,30,expiring),product(2,20,ending(72)));
    for(const shop of [1,2]){
      const first=single(now-hour,...[1,2].map(n=>product(n,35,n===shop?{renewal:"monthly"}:{})));
      const r=compare(current,prior,first);
      assert.equal(r.entries.find(e=>e.offer.shopId===1).alternative,null);
      assert.equal(atShop(r,2).purchaseBlocked,shop===2);
      if(shop===2)assert.equal(r.games[0].lowest.deltaMinor,null);
    }
  }
});

test("a retry checks each live product separately, without combining identifiers from unrelated editions",()=>{
  const listing=product(1,25,{editionId:2,...ending()});
  const prior=single(now-day,product(1,40,{editionId:2})),retry=single(now,listing);
  const different=single(now-hour,product(1,40,{editionId:1}),product(1,40,{productId:"other",editionId:2}));
  const e=atShop(compare(retry,different,prior),1);
  assert.deepEqual([e.deltaMinor,e.reminder,e.purchaseBlocked],[-1500,"24h",false]);

  const inactive={...listing,expiry:iso(now-hour)};
  const first=single(now-hour,inactive,product(1,40,{editionId:2,packageId:10}));
  const lost=atShop(compare(retry,first,prior),1);
  assert.deepEqual([lost.deltaMinor,lost.reminder,lost.purchaseBlocked,lost.reason],[null,null,true,"identity_unknown"]);
});

test("a retry losing the identity of a full-price item cannot produce a promotion or a between-date saving",()=>{
  const current=single(now,offer(1,25,ending())),first=single(now-hour,product(1,50));
  for(const distance of [1,3]){
    const r=compare(current,first,single(now-distance*day,offer(1,50))),e=atShop(r,1);
    assert.deepEqual([r.baseline.daysApart,r.counts.newPromotions,r.counts.priceDrops,e.labels,e.deltaMinor,
      r.games[0].lowest.deltaMinor,e.purchaseBlocked],[distance,0,0,[],null,null,true]);
  }
});

const voucherPair=terms=>[product(1,40,terms),product(1,35,{...terms,voucher:"SAVE"})];
const withoutCode=r=>r.entries.find(e=>e.offer.shopId===1&&e.offer.voucher===null);
const permanent={license:"permanent"};

for(const [name,known,sparse] of [
  ["licence",permanent,{}],
  ["activation",{drm:[{id:3}]},{}],
  ["platform",{platforms:[{id:1}]},{}],
  ["renewal",{renewal:"monthly"},{}],
  ["activation ID",{drm:[{id:3,name:"A"}]},{drm:[{name:"A"}]}],
  ["platform ID",{platforms:[{id:1,name:"B"}]},{platforms:[{name:"B"}]}],
  ["renewal amount",{renewal:monthly(30)},{renewal:"month"}]
]){
  test("shared "+name+" cannot disappear behind extra voucher listings on either side",()=>{
    const yesterday=single(now-day,product(1,40,sparse)),offer=product(1,25,{...sparse,...ending()});
    const pair=voucherPair(known),coupon=product(1,20,{...sparse,voucher:"OTHER"});
    for(const [before,after] of [[pair,[offer]],[[pair[0]],[offer,coupon]],[pair,[offer,coupon]]]){
      const first=single(now-hour,...before),current=single(now,...after);
      for(const history of [[yesterday,first],[first,yesterday],[first]]){
        const r=compare(current,...history),e=withoutCode(r),g=r.games[0],c=r.counts;
        assert.deepEqual([e.offer.priceMinor,e.urgency,e.reason,e.deltaMinor,e.labels,e.unchangedDays,e.display],
          [2500,"24h","terms_unknown",null,[],0,"standard"]);
        assert.deepEqual([e.reminder,e.purchaseBlocked,e.alternative,g.lowest.deltaMinor,g.applicableLowest.currentMinor],
          [null,true,null,null,null]);
        assert.deepEqual([c.offers,c.priceDrops,c.changedGames,c.changedChannels,c.expiring24,c.compressed],
          [after.length,0,0,0,0,0]);
        assert.deepEqual(r,compare(current,...history.toReversed()));
      }
      const prior=single(now-day,...before),daily=officialReport(current,prior),e=withoutCode(daily);
      assert.deepEqual([e.previous,e.reason,e.urgency,e.reminder,e.purchaseBlocked,e.deltaMinor,daily.counts.expiring24],
        [undefined,"terms_unknown","24h",null,true,null,0]);
      prior.prices.games[0].offers.reverse();
      current.prices.games[0].offers.reverse();
      first.prices.games[0].offers.reverse();
      assert.deepEqual(officialReport(current,prior),daily);
      assert.equal(withoutCode(compare(current,first,yesterday)).reason,"terms_unknown");
    }
  });
}

test("a partial price scan rejects only the expiry missing a common condition across yesterday's vouchers",async()=>{
  const before=single(now-day,...voucherPair(permanent),product(2,40));
  const deals=[product(1,25,ending()),product(2,25,ending(30))];
  const {snapshot}=await collected(now,[row(1,...deals)],[id(1),id(2)]);
  const r=compare(snapshot,before),a=atShop(r,1),b=atShop(r,2);
  assert.deepEqual([r.mode,r.baseline,r.official,r.counts.expiring24,r.counts.expiring48],["incomplete",null,null,0,1]);
  assert.deepEqual([a.urgency,a.reminder,a.ineligibleReason,b.reminder],["24h",null,"terms_unknown","48h"]);
  assert(r.entries.every(e=>e.purchaseBlocked&&e.deltaMinor===null&&e.alternative===null));
});

test("a store losing shared terms is neither a replacement nor a reason to hide the next trusted store",()=>{
  for(const withThird of [false,true]){
    const third=withThird?[product(3,30,ending(60))]:[];
    const yesterday=single(now-day,product(1,40),product(2,42),...third);
    const first=single(now-hour,...voucherPair(permanent),product(2,42),...third);
    const current=single(now,product(1,25,ending(72)),product(2,35,ending()),...third);
    const r=compare(current,yesterday,first),a=atShop(r,1),b=atShop(r,2);
    assert.deepEqual([a.purchaseBlocked,a.deltaMinor,b.deltaMinor,b.reminder,b.purchaseBlocked,b.alternative?.shopId],
      [true,null,-700,"24h",false,withThird?3:undefined]);
    assert.deepEqual([b.lowerObservation,r.counts.priceDrops,r.counts.changedChannels,r.counts.expiring24],
      [undefined,1,1,1]);
    assert.deepEqual(r.games[0].applicableLowest,withThird?{currentMinor:3000,shopIds:[3]}:{currentMinor:3500,shopIds:[2]});
  }
});

test("an uncertain multi-offer low cannot borrow another seller's matching history, a trusted tie still can",()=>{
  const yesterday=single(now-day,...voucherPair(permanent),product(2,30));
  for(const tied of [false,true]){
    const r=officialReport(single(now,product(1,25,ending()),product(2,tied?25:30)),yesterday);
    const g=r.games[0];
    assert.deepEqual([g.lowest.currentMinor,g.lowest.shopIds,g.lowest.deltaMinor,g.applicableLowest.shopIds],
      [2500,tied?[1,2]:[1],tied?-500:null,[2]]);
    assert.deepEqual([r.counts.expiring24,r.counts.priceDrops,r.counts.changedGames],[0,tied?1:0,tied?1:0]);
  }
});

test("a credible exact offer wins across voucher codes, distinct editions and other payment plans",()=>{
  const extras=[product(1,36,{voucher:"X",...permanent}),product(1,30,{voucher:"Y",...permanent}),
    product(1,20,{editionId:"other",...permanent}),product(1,15,{license:"trial"})];
  const yesterday=single(now-day,product(1,40),...extras),first=single(now-hour,...extras,product(1,35));
  const current=single(now,...extras,product(1,25,ending())),r=compare(current,first,yesterday);
  const e=withoutCode(r);
  assert.deepEqual([r.entries.length,e.deltaMinor,e.reminder,e.purchaseBlocked,r.counts.priceDrops],[5,-1500,"24h",false,1]);
  assert.deepEqual(r.entries.filter(x=>x.offer.voucher).map(x=>x.offer.voucher).sort(),["X","Y"]);
  assert.equal(r.entries.filter(x=>x.status==="unchanged").length,4);
  for(const run of [yesterday,first,current])run.prices.games[0].offers.reverse();
  assert.deepEqual(compare(current,yesterday,first),r);
});

test("inactive, conflicting, unrelated or anomalous candidates alone cannot erase a trusted retry",()=>{
  const withIds=offer=>({editionId:"base",packageId:1,...offer});
  const y=single(now-day,withIds(product(1,40))),current=single(now,withIds(product(1,25,ending())));
  const pair=voucherPair(permanent);
  for(const candidates of [
    pair.map(v=>({...v,expiry:iso(now-hour)})),pair.map(v=>({...v,startsAt:iso(now)})),
    pair.map(v=>({...v,editionId:"other"})),pair.map(v=>({...v,packageId:2})),
    [product(1,25,permanent),product(1,20,permanent)],
    [product(1,40,{...permanent,cut:95}),product(1,35,{productId:"other",...permanent})]
  ]){
    const r=compare(current,y,single(now-hour,...candidates.map(withIds))),e=withoutCode(r);
    assert.deepEqual([e.deltaMinor,e.reminder,e.purchaseBlocked,r.counts.priceDrops],[-1500,"24h",false,1]);
  }
});

test("invalid exact lookalikes and expired plans cannot overrule a shared live term",()=>{
  const yesterday=single(now-day,product(1,40)),current=single(now,product(1,25,ending()));
  for(const others of [[product(1,40,{cut:95})],[product(1,40),product(1,42)],
    [product(1,40,{expiry:iso(now-hour)})],[product(1,40,{editionId:2})]]){
    const active=product(1,35,{...permanent,voucher:"X"});
    const first=single(now-hour,active,...others,product(1,30,{...permanent,voucher:"Y"}));
    const e=withoutCode(compare(current,first,yesterday));
    assert.deepEqual([e.reason,e.reminder,e.purchaseBlocked,e.deltaMinor],["terms_unknown",null,true,null]);
  }
});

test("independent incomplete variants cannot be stitched into a shared known condition",()=>{
  const yesterday=single(now-day,product(1,40)),current=single(now,product(1,25,ending()));
  const first=single(now-hour,product(1,40,permanent),product(1,35,{drm:[{id:2}],voucher:"SAVE"}));
  const e=withoutCode(compare(current,first,yesterday));
  assert.deepEqual([e.deltaMinor,e.reminder,e.purchaseBlocked],[-1500,"24h",false]);
});

test("evidence recovered on a retry cannot silently authorize buying against a sparse first record",()=>{
  for(const [full,thin,reason] of [[{},{productId:null},"identity_unknown"],[permanent,{},"terms_unknown"],
    [{platforms:[{id:1}]},{},"terms_unknown"],[{renewal:"month"},{},"terms_unknown"]]){
    const yesterday=single(now-day,product(1,40,full)),first=single(now-hour,product(1,40,thin));
    const retry=single(now,product(1,25,{...full,...ending()}));
    const e=withoutCode(compare(retry,first,yesterday));
    assert.deepEqual([e.reason,e.deltaMinor,e.purchaseBlocked,e.reminder],[reason,null,true,null]);
    const normal=withoutCode(compare(retry,yesterday));
    assert.deepEqual([normal.deltaMinor,normal.purchaseBlocked,normal.reminder],[-1500,false,"24h"]);
  }
});

test("explicit licence and voucher changes are distinct from lost evidence",()=>{
  const prior=single(now-day,product(1,40,{...permanent,voucher:"FIRST"}));
  const changed=single(now,product(1,25,{license:"subscription",voucher:"SECOND"}));
  const e=officialReport(changed,prior).entries[0];
  assert.deepEqual([e.labels,e.deltaMinor,e.purchaseBlocked],[["license_changed","voucher_changed"],null,true]);
  const separate=single(now-day,...voucherPair(permanent));
  const current=single(now,product(1,25,{...permanent,...ending()}));
  assert.deepEqual(withoutCode(officialReport(current,separate)).labels,["price_drop","window_changed"]);
});

test("one shared condition suffices across different voucher plans, including a deadline just passed",()=>{
  const prior=single(now-day,product(1,40,{...permanent,platforms:[{id:1}]}),
    product(1,30,{...permanent,platforms:[{id:2}],voucher:"SAVE"}),product(2,20,ending(72)));
  for(const expiry of [iso(now+1000),iso(reportAt+hour)]){
    const r=officialReport(single(now,product(1,25,{expiry}),product(2,20,ending(72))),prior);
    const entry=withoutCode(r);
    assert.deepEqual([entry.ineligibleReason,entry.reminder,entry.alternative,entry.purchaseBlocked],
      ["terms_unknown",null,null,true]);
    assert.equal(atShop(r,2).purchaseBlocked,false);
  }
});

test("distinct explicit plans cannot choose a licence by voucher price, but an exact plan stays comparable",()=>{
  const plans=[product(1,40,permanent),product(1,30,{license:"trial",voucher:"SHORT"})];
  for(const variants of [plans,plans.toReversed()]){
    const prior=single(now-day,...variants);
    const changed=officialReport(single(now,product(1,25,{license:"subscription"})),prior).entries[0];
    assert.deepEqual([changed.reason,changed.previous,changed.labels,changed.deltaMinor,changed.purchaseBlocked],
      ["ambiguous",undefined,[],null,true]);
    const exact=officialReport(single(now,product(1,25,{license:"trial",voucher:"SHORT"})),prior).entries[0];
    assert.deepEqual([exact.match,exact.previous.priceMinor,exact.deltaMinor,exact.purchaseBlocked],
      ["product",3000,-500,true]);
  }
});

test("a promotion wholly between a retry and its report cannot trigger a replacement",()=>{
  const coupon={voucher:"ONLY"},window={startsAt:iso(now+2*60000),expiry:iso(now+12*60000)};
  for(const [before,after] of [[{},coupon],[coupon,{}],[{license:"trial"},permanent],[{},{}]]){
    const first=single(now-hour,product(1,40,before));
    const retry=single(now,product(1,25,{...after,...window}),product(2,20,{license:after.license,...ending(72)}));
    assert.equal(officialReport(retry,first).selected.observedAt,iso(now-hour));
    const r=compare(retry,first),a=r.entries.find(e=>e.offer.shopId===1),b=atShop(r,2);
    assert.deepEqual([r.attempt.complete,r.entries.length,a.offer.state,a.offer.priceMinor],[true,2,"upcoming",2500]);
    assert.notEqual(a.state,"active");
    assert.deepEqual([a.purchaseBlocked,a.reminder,a.deltaMinor,a.alternative,a.labels],[true,null,null,null,[]]);
    assert.deepEqual([b.offer.priceMinor,b.purchaseBlocked,r.games[0].applicableLowest.shopIds],[2000,false,[2]]);
  }
});

test("only a promotion live at sampling can suggest a replacement when it ends exactly at report time",()=>{
  const first=single(now-hour,product(1,40));
  for(const start of [now-hour,now,now+1]){
    const retry=single(now,product(1,25,{startsAt:iso(start),expiry:iso(reportAt)}),product(2,20,ending(72)));
    const r=compare(retry,first),a=withoutCode(r);
    assert.notEqual(a.state,"active");
    assert.deepEqual([a.purchaseBlocked,a.reminder,a.deltaMinor],[true,null,null]);
    if(start<=now){
      assert.deepEqual([a.offer.state,a.state,a.alternative],["active","expired_since_sample",atShop(r,2).offer]);
    }else assert.deepEqual([a.offer.state,a.alternative],["upcoming",null]);
  }
});

test("a minimum with missing terms or identity cannot use a different seller's price history",()=>{
  for(const known of [permanent,{drm:[{id:1}]},{platforms:[{id:2}]},{renewal:"month"},{editionId:"base"}]){
    const variants=voucherPair(known);
    for(const offers of [[variants[0]],variants]){
      const prior=single(now-day,...offers,product(2,30)),current=single(now,product(1,25),product(2,30));
      const r=officialReport(current,prior),g=r.games[0],a=atShop(r,1);
      assert.deepEqual([a.reason,a.purchaseBlocked,a.deltaMinor],[known.editionId?"identity_unknown":"terms_unknown",true,null]);
      assert.deepEqual(g.lowest,{currentMinor:2500,previousMinor:3000,deltaMinor:null,shopIds:[1],previousShopIds:[2]});
      assert.deepEqual(g.applicableLowest,{currentMinor:3000,shopIds:[2]});
      assert.deepEqual([g.labels,r.counts.priceDrops,r.counts.changedGames],[[],0,0]);
      prior.prices.games[0].offers.reverse();
      current.prices.games[0].offers.reverse();
      assert.deepEqual(officialReport(current,prior),r);
    }
  }
});

test("a verified seller tied with a listing that lost its licence keeps the observed drop",()=>{
  const prior=single(now-day,product(1,40,permanent),product(2,30));
  const r=officialReport(single(now,product(1,25),product(2,25)),prior),g=r.games[0];
  assert.deepEqual([atShop(r,1).purchaseBlocked,atShop(r,2).deltaMinor,r.counts.priceDrops],[true,-500,1]);
  assert.deepEqual([g.lowest.shopIds,g.lowest.deltaMinor,g.applicableLowest.shopIds,g.labels],[[1,2],-500,[2],[]]);
});

test("a real change of cheapest seller stays comparable even for an owned game",()=>{
  for(const owner of ["unowned","owned"]){
    const prior=single(now-day,product(1,40),product(2,30)),current=single(now,product(1,25),product(2,30));
    for(const run of [prior,current])run.ownership.byGame.set(id(1),owner);
    const r=officialReport(current,prior),g=r.games[0],a=atShop(r,1);
    assert.deepEqual([a.purchaseBlocked,a.deltaMinor,r.counts.priceDrops],[owner==="owned",-1500,1]);
    assert.deepEqual(g.lowest,{currentMinor:2500,previousMinor:3000,deltaMinor:-500,shopIds:[1],previousShopIds:[2]});
    assert.deepEqual([g.labels,g.applicableLowest.shopIds],[["lowest_shop_changed"],owner==="owned"?[]:[1]]);
  }
});

for(const [field,one,other] of [
  ["license","permanent","trial"],["drm",[{id:1}],[{id:2}]],
  ["platforms",[{id:3}],[{id:4}]],["renewal","month","year"]
]){
  const known={[field]:one};
  const plans=[product(1,40,known),product(1,45,{[field]:other,voucher:"ALT"})];
  test("different prior plans prove the loss of "+field+" without obscuring a trusted tied seller",()=>{
    const prior=single(now-day,...plans,product(2,30));
    for(const tied of [false,true]){
      const current=single(now,product(1,25,ending()),product(2,tied?25:30));
      const r=officialReport(current,prior),a=atShop(r,1),g=r.games[0];
      assert.deepEqual([a.offer.priceMinor,a.state,a.urgency,a.reason,a.deltaMinor,a.previous],
        [2500,"active","24h","terms_unknown",null,undefined]);
      assert.deepEqual([a.purchaseBlocked,a.reminder,a.display,r.counts.expiring24],[true,null,"standard",0]);
      assert.deepEqual(g.lowest,{currentMinor:2500,previousMinor:3000,deltaMinor:tied?-500:null,
        shopIds:tied?[1,2]:[1],previousShopIds:[2]});
      assert.deepEqual(g.applicableLowest,{currentMinor:tied?2500:3000,shopIds:[2]});
      assert.deepEqual([g.labels,atShop(r,2).deltaMinor,r.counts.priceDrops,r.counts.changedGames],
        [[],tied?-500:0,Number(tied),Number(tied)]);
      prior.prices.games[0].offers.reverse();
      assert.deepEqual(officialReport(current,prior),r);
    }
  });

  test("different first-run plans prevent a sparse retry matching yesterday after losing "+field,()=>{
    const first=single(now-hour,...plans),prior=single(now-day,product(1,40));
    const retry=single(now,product(1,25,ending())),r=compare(retry,first,prior),e=atShop(r,1),g=r.games[0];
    assert.deepEqual([e.offer.priceMinor,e.urgency,e.reason,e.purchaseBlocked,e.reminder,e.display],
      [2500,"24h","terms_unknown",true,null,"standard"]);
    assert.deepEqual([e.deltaMinor,e.previous,e.labels,g.lowest.currentMinor,g.lowest.previousMinor,
      g.lowest.deltaMinor,g.applicableLowest.currentMinor],[null,undefined,[],2500,4000,null,null]);
    assert.deepEqual([r.counts.priceDrops,r.counts.changedGames,r.counts.expiring24],[0,0,0]);
    assert.deepEqual(officialReport(retry,first,prior).entries,officialReport(first,prior).entries);
    first.prices.games[0].offers.reverse();
    assert.deepEqual(compare(retry,prior,first),r);

    const exact=single(now,product(1,25,{...known,...ending()}));
    const sale=atShop(compare(exact,first,single(now-day,product(1,42,known))),1);
    assert.deepEqual([sale.deltaMinor,sale.reminder,sale.purchaseBlocked],[-1700,"24h",false]);
  });
}

test("a licence on one plan and activation on another do not disqualify either tied drop",()=>{
  const prior=single(now-day,product(1,40),product(2,30));
  const first=single(now-hour,product(1,40,permanent),product(1,35,{drm:[{id:2}],voucher:"ALT"}),product(2,30));
  const r=compare(single(now,product(1,25,ending()),product(2,25)),first,prior);
  assert.deepEqual([atShop(r,1).deltaMinor,atShop(r,1).reminder,atShop(r,2).deltaMinor,r.counts.priceDrops],
    [-1500,"24h",-500,2]);
  assert.deepEqual(r.games[0].applicableLowest,{currentMinor:2500,shopIds:[1,2]});
});

for(const [detail,known,other,sparse] of [
  ["renewal amount",{renewal:monthly(30)},{renewal:monthly(35)},{renewal:"month"}],
  ["activation ID",{drm:[{id:61,name:"Steam"}]},{drm:[{id:88,name:"GOG"}]},{drm:[{name:"Steam"}]}],
  ["platform ID",{platforms:[{id:1,name:"Windows"}]},{platforms:[{id:2,name:"Linux"}]},{platforms:[{name:"Windows"}]}]
]){
  const sale=product(1,25,{...sparse,...ending()});
  const second=amount=>product(2,amount,sparse);
  function* variants(){
    for(const voucher of [null,"ALT"])for(const reverse of [false,true]){
      yield (at,...extra)=>{
        const snapshot=single(at,product(1,40,known),product(1,45,{...other,voucher}),...extra);
        // Exercise both orders at comparison time, after normalization sorts the offers.
        if(reverse)snapshot.prices.games[0].offers.reverse();
        return snapshot;
      };
    }
  }

  test("losing the "+detail+" across distinct plans cannot borrow the unchanged seller's minimum",()=>{
    const current=single(now,sale,second(30));
    for(const plans of variants()){
      const r=officialReport(current,plans(now-day,second(30))),g=r.games[0],a=atShop(r,1);
      assert.deepEqual(g.lowest,{currentMinor:2500,previousMinor:3000,deltaMinor:null,shopIds:[1],previousShopIds:[2]});
      assert.deepEqual(g.applicableLowest,{currentMinor:3000,shopIds:[2]});
      assert.deepEqual([a.urgency,a.reminder,a.display,a.purchaseBlocked,a.deltaMinor],["24h",null,"standard",true,null]);
      assert.deepEqual([g.labels,r.counts.priceDrops,r.counts.changedGames,r.counts.expiring24],[[],0,0,0]);
    }
  });

  test("a retry losing the "+detail+" cannot match yesterday through two sparse observations",()=>{
    const prior=single(now-day,product(1,40,sparse)),retry=single(now,sale);
    for(const plans of variants()){
      const first=plans(now-hour),r=compare(retry,prior,first),a=atShop(r,1),g=r.games[0];
      assert.deepEqual(compare(retry,first,prior),r);
      assert.deepEqual(officialReport(retry,first,prior).entries,officialReport(first,prior).entries);
      assert.deepEqual([a.offer.priceMinor,a.reason,a.deltaMinor,a.previous,a.labels],
        [2500,"terms_unknown",null,undefined,[]]);
      assert.deepEqual([a.urgency,a.reminder,a.display,a.purchaseBlocked],["24h",null,"standard",true]);
      assert.deepEqual([g.lowest.currentMinor,g.lowest.previousMinor,g.lowest.deltaMinor,g.applicableLowest.currentMinor,
        r.counts.priceDrops,r.counts.changedGames],[2500,4000,null,null,0,0]);
    }
  });

  test("a partial scan keeps the independent deadline after losing the "+detail+" across plans",async()=>{
    const deals=[sale,product(2,30,{...sparse,...ending(30)})];
    const {snapshot}=await collected(now,[row(1,...deals)],[id(1),id(2)]);
    for(const plans of variants()){
      const r=compare(snapshot,plans(now-day,second(30))),a=atShop(r,1),b=atShop(r,2);
      assert.deepEqual([r.mode,r.attempt.complete,b.reminder,b.purchaseBlocked],["incomplete",false,"48h",true]);
      assert.deepEqual([a.urgency,a.reminder,a.display,a.alternative,a.purchaseBlocked],["24h",null,"standard",null,true]);
      assert.deepEqual([r.counts.expiring24,r.counts.expiring48,r.counts.priceDrops],[0,1,0]);
    }
  });

  test("losing the "+detail+" across plans preserves a trusted tied drop without a shop change",()=>{
    const current=single(now,sale,second(25));
    for(const plans of variants()){
      const r=officialReport(current,plans(now-day,second(30))),g=r.games[0],b=atShop(r,2);
      assert.deepEqual([g.lowest.shopIds,g.lowest.deltaMinor,g.applicableLowest.shopIds],[[1,2],-500,[2]]);
      assert.deepEqual([b.deltaMinor,b.purchaseBlocked,r.counts.priceDrops,r.counts.changedChannels],[-500,false,1,1]);
      assert.deepEqual([g.labels,atShop(r,1).reminder,atShop(r,1).purchaseBlocked],[[],null,true]);
    }
  });

  test("a matching "+detail+" keeps yesterday's actual price as the retry baseline",()=>{
    const prior=single(now-day,product(1,42,known)),retry=single(now,product(1,25,{...known,...ending()}));
    for(const plans of variants()){
      const r=compare(retry,plans(now-hour),prior),a=atShop(r,1);
      assert.deepEqual([a.previous.priceMinor,a.deltaMinor,a.reminder,a.purchaseBlocked],[4200,-1700,"24h",false]);
      assert.deepEqual([r.games[0].applicableLowest.currentMinor,r.counts.priceDrops],[2500,1]);
    }
  });

  test("a credible exact plan without the "+detail+" preserves the same-price streak",()=>{
    const listing=product(1,25,sparse),prior=single(now-day,listing),retry=single(now,listing);
    for(const plans of variants()){
      const r=compare(retry,plans(now-hour,listing),prior),a=atShop(r,1);
      assert.deepEqual([a.deltaMinor,a.unchangedDays,a.display,a.purchaseBlocked,r.counts.compressed],
        [0,2,"compact",false,1]);
    }
  });
}

test("a price on one plan and an activation ID on another cannot establish a shared lost detail",()=>{
  const sparse={renewal:"month",drm:[{name:"Steam"}]};
  const prior=single(now-day,product(1,40,sparse)),retry=single(now,product(1,25,{...sparse,...ending()}));
  const first=single(now-hour,product(1,40,{...sparse,renewal:monthly(30)}),
    product(1,45,{...sparse,drm:[{id:61,name:"Steam"}],voucher:"ALT"}));
  const a=atShop(compare(retry,first,prior),1);
  assert.deepEqual([a.deltaMinor,a.reminder,a.purchaseBlocked],[-1500,"24h",false]);
});

test("different names alone do not prove an earlier numeric ID was lost",()=>{
  for(const field of ["drm","platforms"]){
    const named=name=>({[field]:[{name}]});
    const prior=single(now-day,product(1,40,named("A")));
    const first=single(now-hour,product(1,40,named("B")),product(1,45,named("C")));
    const retry=single(now,product(1,25,{...named("A"),...ending()}));
    const a=atShop(compare(retry,first,prior),1);
    assert.deepEqual([a.deltaMinor,a.reminder,a.purchaseBlocked],[-1500,"24h",false]);
  }
});

for(const field of ["drm","platforms"]){
  test("mixed "+field+" distinguish a lost ID from an additional unresolved name",()=>{
    const labels=(...items)=>({[field]:items.map(value=>typeof value==="number"?{id:value}:{name:value})});
    for(const voucher of [null,"ALT"]){
      const first=single(now-hour,product(1,40,labels(1,2,"C")),product(1,45,{...labels(1,3,"C"),voucher}));
      for(const lost of [false,true]){
        const terms=lost?labels(1,"A","C"):labels(1,2,"A","C");
        const retry=single(now,product(1,25,{...terms,...ending()})),prior=single(now-day,product(1,40,terms));
        const r=compare(retry,first,prior),a=atShop(r,1);
        assert.deepEqual([a.deltaMinor,a.reminder,a.purchaseBlocked,r.counts.priceDrops],
          lost?[null,null,true,0]:[-1500,"24h",false,1]);
        first.prices.games[0].offers.reverse();
        assert.deepEqual(compare(retry,first,prior),r);
      }
    }
  });
}
