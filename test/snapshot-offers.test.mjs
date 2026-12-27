import assert from "node:assert/strict";
import test from "node:test";
import {priceTable} from "../src/itad.mjs";
import {normalizeOfferBatch} from "../src/snapshot-offers.mjs";

const now=Date.parse("2030-01-02T08:45:00+08:00");
const id=n=>"aa000000-0000-4000-8000-"+String(n).padStart(12,"0");
const price=(amount,currency="CNY")=>({amount,currency});
const deal=(shop,amount,fields={})=>({
  shop:{id:shop,name:"Shop "+shop},price:price(amount),regular:price(50),cut:50,
  url:"https://example.test/offer/"+shop+"?ref=keep",...fields
});
const batch=(ids,rows)=>normalizeOfferBatch(ids,rows,{now});
const one=deals=>batch([id(1)],[{id:id(1),deals}]);

test("all shops survive when the lowest price stays the same",()=>{
  const yesterday=normalizeOfferBatch([id(1)],[{id:id(1),deals:[deal(2,30,{cut:40}),deal(1,20,{cut:60})]}],
    {now:now-86400000});
  const today=one([deal(1,20,{cut:60}),deal(2,25)]);
  assert(today.complete&&yesterday.complete);
  assert.equal(yesterday.observedAt,"2030-01-01T00:45:00.000Z");
  assert.deepEqual([today.source,today.market,today.currency,today.observedAt],
    ["itad","CN","CNY","2030-01-02T00:45:00.000Z"]);
  const before=yesterday.games[0].offers,after=today.games[0].offers;
  assert.deepEqual(after.map(o=>o.shopId),[1,2]);
  assert.deepEqual(after.map((o,i)=>o.priceMinor-before[i].priceMinor),[0,-500]);
  assert.equal(after[1].regularMinor,5000);
  assert.equal(after[1].url,"https://example.test/offer/2?ref=keep");
  assert.equal(today.games[0].status,"discounted");
});

test("a 200-game response missing one ID cannot be completed by an unrelated row",()=>{
  const ids=Array.from({length:200},(_,i)=>id(i+1));
  const rows=ids.slice(1).map(id=>({id,deals:[]}));
  for(const extra of [[],[{id:id(201),deals:[deal(1,1)]}]]){
    const result=batch(ids,[...rows,...extra]);
    assert.equal(result.complete,false);
    const c=result.coverage;
    assert.equal(c.returnedRows,199+extra.length);
    assert.deepEqual([c.requestedGames,c.receivedGames,c.missingGames,c.unexpectedRows],[200,199,1,extra.length]);
    assert.deepEqual(result.games[0],{gameId:ids[0],status:"missing",offers:[]});
    assert.equal(result.games.length,200);
    assert.equal(c.validOffers,0);
  }
});

test("duplicate IDs are quarantined irrespective of order and UUID case",()=>{
  const rows=[{id:id(2),deals:[deal(2,25)]},{id:id(1),deals:[deal(1,2)]},
    {id:id(1).toUpperCase(),deals:[deal(1,3)]}];
  const result=batch([id(1),id(2)],rows);
  assert.equal(result.complete,false);
  assert.equal(result.coverage.duplicateRows,1);
  assert.deepEqual([result.coverage.returnedRows,result.coverage.receivedGames],[3,2]);
  assert.deepEqual(result.games[0],{gameId:id(1),status:"duplicate",offers:[]});
  assert.equal(result.games[1].offers[0].priceMinor,2500);
  assert.deepEqual(batch([id(2),id(1).toUpperCase()],rows.reverse()),result);
});

test("explicit empty, regular price, unavailable price and missing row remain distinct",()=>{
  const result=batch([1,2,3,4,5,6].map(id),[
    {id:id(1),deals:[]},
    {id:id(2),deals:[deal(1,50,{cut:0})]},
    {id:id(3),deals:[deal(1,50,{price:null})]},
    {id:id(4),deals:null},{id:id(5)}
  ]);
  assert.equal(result.complete,false);
  assert.deepEqual(result.games.map(g=>g.status),
    ["no_offers","no_discount","incomplete","invalid_row","invalid_row","missing"]);
  assert.deepEqual(result.games[2].issues,["missing_price"]);
  assert.deepEqual(result.games[3].issues,["null_deals"]);
  assert.deepEqual(result.games[4].issues,["missing_deals"]);
  assert.deepEqual(batch([id(1)],[{id:id(1),deals:{}}]).games[0].issues,["invalid_deals"]);
  assert.equal(result.coverage.invalidRows,2);
  assert.equal(result.coverage.missingGames,1);
  assert(one([]).complete);
  assert(one([deal(1,50,{cut:0})]).complete);
  assert(batch([],[]).complete);
});

test("unexpected response shape or invalid row never establishes complete coverage",()=>{
  for(const rows of [null,undefined,{},42,"private body"]){
    const result=batch([],rows);
    assert.equal(result.complete,false);
    assert.equal(result.error,"invalid_response");
  }
  const result=batch([id(1)],[{id:id(1),deals:[]},null,{id:"private body",deals:[]}]);
  assert.equal(result.complete,false);
  assert.equal(result.coverage.invalidRows,2);
  assert(!JSON.stringify(result).includes("private"));
  const wrongKey=new Map([[id(2),{id:id(1),deals:[]}]]);
  assert.equal(batch([id(1)],wrongKey).complete,false);
});

test("the existing ITAD priceTable and raw response yield the same data without extra requests",async()=>{
  const ids=[id(1),id(2)],rows=[{id:id(2).toUpperCase(),deals:[]},{id:id(1),deals:[deal(1,12)]}];
  let calls=0;
  const table=await priceTable((path,body)=>{
    calls++;
    assert.equal(path,"/games/prices/v3?country=CN");
    assert.deepEqual(body,ids);
    return rows;
  },ids,"CN");
  assert.deepEqual(batch(ids,table),batch(ids,rows));
  assert(batch(ids,table).complete);
  table.delete(id(2));
  assert.equal(batch(ids,table).complete,false);
  assert.equal(calls,1);
});

test("keep editions, packages, voucher and renewal terms even for one seller and price",()=>{
  const introductory=deal(1,10.8,{editionId:"intro",productId:"A",packageId:7,
    license:"subscription",renewal:{period:"month",price:price(28)},voucher:"FIRST"});
  const standard=deal(1,95.2,{editionId:"standard",productId:"B",packageId:8,license:"permanent",
    regular:price(119),cut:20});
  const rows=[introductory,standard,{...introductory,voucher:"OTHER"},
    {...introductory,renewal:{period:"month",price:price(35)}}];
  const result=one(rows),offers=result.games[0].offers;
  assert(result.complete);
  assert.equal(offers.length,4);
  const base=offers.find(o=>o.editionId==="standard");
  assert.deepEqual([base.priceMinor,base.productId,base.packageId,base.license,base.renewal],[9520,"B",8,"permanent",null]);
  const intro=offers.filter(o=>o.editionId==="intro");
  assert(intro.every(o=>o.priceMinor===1080&&o.renewal.period==="month"));
  assert.deepEqual(intro.map(o=>o.renewal.priceMinor).sort(),[2800,2800,3500]);
  assert.deepEqual(intro.map(o=>o.voucher).sort(),["FIRST","FIRST","OTHER"]);
  assert.deepEqual(one(rows.reverse()),result);
});

test("blank vouchers mean no code while distinct nonempty codes keep their exact spelling",()=>{
  const offers=[deal(1,25),...[null,""," \t ","0","SAVE"," SAVE "].map(voucher=>deal(1,25,{voucher}))];
  const result=one(offers);
  assert(result.complete);
  const codes=result.games[0].offers.map(o=>o.voucher);
  assert.equal(codes.filter(v=>v===null).length,4);
  assert.deepEqual(codes.filter(v=>v!==null).sort(),[" SAVE ","0","SAVE"]);
  assert.deepEqual(one(offers.reverse()),result);
  for(const voucher of [0,false,[],{}]){
    const invalid=one([deal(1,25,{voucher}),deal(2,25)]);
    assert.equal(invalid.complete,false);
    assert.deepEqual(invalid.games[0].issues,["invalid_terms"]);
    assert.deepEqual(invalid.games[0].offers.map(o=>o.shopId),[2]);
  }
});

test("contradictory cuts cannot verify a promotion or displace a valid rounded offer",()=>{
  const rounded=deal(3,6.67,{regular:price(10),cut:33});
  assert(one([rounded]).complete);
  for(const bad of [deal(1,25,{cut:100}),deal(2,25,{regular:price(10)})]){
    const result=one([bad,rounded]);
    assert.equal(result.complete,false);
    assert.equal(result.games[0].status,"incomplete");
    assert.deepEqual(result.games[0].issues,["invalid_discount"]);
    assert.deepEqual(result.games[0].offers.map(o=>[o.priceMinor,o.discountPercent]),[[667,33]]);
    assert.deepEqual([result.coverage.validOffers,result.coverage.invalidOffers],[1,1]);
  }
  const free=one([deal(1,0,{cut:100})]);
  assert(free.complete);
  assert.equal(free.games[0].offers[0].priceMinor,0);
  assert.equal(free.games[0].offers[0].license,null);
});

test("only amount in the stated currency supplies minor units, never an unscaled amountInt",()=>{
  const amount=one([deal(1,25)]);
  assert.deepEqual(one([deal(1,25,{price:{...price(25),amountInt:9999}})]),amount);
  const missing=one([deal(1,25,{price:{amountInt:2500,currency:"CNY"}})]);
  assert.deepEqual(missing.games[0].issues,["invalid_price"]);
});

test("shop, activation and supported platforms stay separate, with no title-based joins",()=>{
  const drm=[{id:2,name:"Second"},{id:1,name:"First"}],platforms=[{id:3,name:"OS"}];
  const source=deal(1,25,{drm,platforms,notes:"private",shop:{id:1},url:null});
  const rows=[{id:id(2),title:"Same",deals:[{shop:{id:1},price:price(0),cut:100}]},
    {id:id(1),title:"Same",deals:[source]}];
  const before=structuredClone(rows);
  const result=batch([id(2),id(1)],rows);
  assert(result.complete);
  assert.deepEqual(rows,before);
  assert.equal(result.games.length,2);
  const [a,b]=result.games.map(g=>g.offers[0]);
  assert.deepEqual(a.activation,[drm[1],drm[0]]);
  assert.deepEqual(a.platforms,platforms);
  assert.deepEqual([b.activation,b.regularMinor,b.editionId,b.shopName,b.priceMinor],[null,null,null,null,0]);
  assert(!JSON.stringify(result).includes("private"));
  source.drm.reverse();
  assert.deepEqual(batch([id(1),id(2)],rows.reverse()),result);
  source.drm[0].name="Changed";
  assert.equal(a.activation[0].name,"First");
});

test("only exact minor units are accepted, including for original and renewal prices",()=>{
  for(const amount of [-1,NaN,Infinity,"12",null,0.001,0.291,Number.MAX_SAFE_INTEGER]){
    const result=one([deal(1,amount),deal(2,25,{regular:price(amount)}),
      deal(3,25,{renewal:{period:"month",price:price(amount)}})]);
    assert.equal(result.complete,false);
    assert.equal(result.coverage.invalidOffers,3);
    assert.equal(result.coverage.validOffers,0);
    assert.deepEqual(result.games[0].issues,Array(3).fill("invalid_price"));
  }
  const result=one([deal(1,0.29),deal(2,12.34)]);
  assert(result.complete);
  assert.deepEqual(result.games[0].offers.map(o=>o.priceMinor),[29,1234]);
});

test("foreign money never leaks into the target currency or hides valid sibling offers",()=>{
  const result=one([deal(1,25),deal(2,1,{price:price(1,"USD")}),
    deal(3,1,{regular:price(2,"USD")}),deal(4,1,{renewal:{period:"month",price:price(1.125,"KWD")}})]);
  assert.equal(result.complete,false);
  assert.deepEqual(result.games[0].issues,Array(3).fill("currency_mismatch"));
  assert.equal(result.games[0].status,"incomplete");
  assert.deepEqual(result.games[0].offers.map(o=>o.priceMinor),[2500]);
  assert.deepEqual([result.coverage.validOffers,result.coverage.invalidOffers],[1,3]);
  const jp=normalizeOfferBatch([id(1)],[{id:id(1),deals:[deal(2,1,{price:price(980,"JPY"),regular:null})]}],
    {market:"JP",currency:"JPY",now});
  assert(jp.complete);
  assert.deepEqual([jp.market,jp.currency,jp.games[0].offers[0].priceMinor],["JP","JPY",980]);
});

test("use the injected clock, keep expired and future evidence separate from active prices",()=>{
  const at="2030-01-02T08:45:00+08:00",later="2030-01-02T00:45:00.001Z";
  const inactive=[deal(1,5,{expiry:at}),deal(2,6,{startsAt:later})];
  const result=one(inactive);
  assert(result.complete);
  assert.equal(result.games[0].status,"inactive_only");
  assert.deepEqual(result.games[0].offers.map(o=>o.state),["expired","upcoming"]);
  const active=one([...inactive,deal(3,50,{cut:0,startsAt:at,expiry:later}),
    deal(4,50,{cut:0,expiry:null,timestamp:at})]);
  assert.equal(active.games[0].status,"no_discount");
  const [,,timed,unknown]=active.games[0].offers;
  assert.equal(timed.state,"active");
  assert.equal(timed.startsAt,active.observedAt);
  assert.equal(timed.expiresAt,later);
  assert.equal(unknown.reportedAt,active.observedAt);
  assert.equal(unknown.startsAt,null);
  assert.equal(unknown.expiresAt,null);
});

test("bad times, cuts, shop IDs and terms do not become verified observations",()=>{
  for(const [code,overrides] of [
    ["invalid_time",{expiry:"2030-02-30T12:00:00Z"}],
    ["invalid_time",{timestamp:"2030-01-02T12:00:00"}],
    ["invalid_time",{startsAt:"2030-01-02T12:00:00Z",expiry:"2030-01-02T11:30:00Z"}],
    ["invalid_discount",{cut:101}],["invalid_discount",{cut:5.5}],["invalid_shop",{shop:{name:"X"}}],
    ["invalid_identity",{productId:{}}],["invalid_terms",{drm:[null]}],
    ["invalid_terms",{drm:[{name:"Steam",id:-1}]}],
    ["invalid_terms",{voucher:{private:true}}],["invalid_renewal",{renewal:{period:"monthly"}}],
    ["invalid_url",{url:"javascript:private"}]
  ]){
    const result=one([deal(1,25,overrides)]);
    assert.equal(result.complete,false);
    assert.deepEqual(result.games[0].issues,[code]);
    assert.equal(result.games[0].offers.length,0);
    assert(!JSON.stringify(result).includes("private"));
  }
});

test("reject invalid requests before reconciling any provider data",()=>{
  for(const ids of [null,["not-a-uuid"],[id(1),id(1).toUpperCase()],new Array(1)]){
    assert.throws(()=>batch(ids,[]),/requested IDs/);
  }
  for(const options of [{market:"China"},{currency:"¥"},{now:Infinity},{now:NaN}]){
    assert.throws(()=>normalizeOfferBatch([],[],options),/Invalid/);
  }
});

test("ten times the sample volume stays deterministic without truncating channels or long values",()=>{
  const long="券".repeat(420000);
  const rows=Array.from({length:930},(_,i)=>({
    id:id(i+1),deals:Array.from({length:i<460?5:4},(_,j)=>deal(j+1,10+j))
  }));
  rows[0].deals[0].voucher=long;
  let total=0;
  for(let i=0;i<rows.length;i+=200){
    const part=rows.slice(i,i+200),ids=part.map(r=>r.id);
    const result=batch(ids,part);
    assert(result.complete);
    assert.equal(result.coverage.receivedGames,part.length);
    if(!i)assert.equal(result.games[0].offers[0].voucher,long);
    total+=result.coverage.validOffers;
    const reversed=part.reverse().map(r=>({...r,deals:r.deals.slice().reverse()}));
    assert.deepEqual(batch(ids.reverse(),reversed),result);
  }
  assert.equal(total,4180);
});

test("CNY keeps free and 29-fen offers but rejects fractional fen, negatives and unsafe totals",()=>{
  const amounts=[0,0.29,10.001,-0.01,Number.MAX_SAFE_INTEGER+1,1e14];
  const result=one(amounts.map((amount,i)=>deal(i+1,amount,{cut:i?50:100})));
  assert.equal(result.complete,false);
  assert.deepEqual(result.games[0].offers.map(o=>o.priceMinor),[0,29]);
  assert.deepEqual(result.games[0].issues,Array(4).fill("invalid_price"));
  assert.deepEqual([result.coverage.validOffers,result.coverage.invalidOffers],[2,4]);
  assert.equal(one([deal(1,0,{cut:100})]).games[0].status,"discounted");
  assert.deepEqual(one([deal(1,0,{price:price(0,"USD")})]).games[0].issues,["currency_mismatch"]);
});

test("calendar rollovers, illegal times and zone-less dates cannot establish a price",()=>{
  for(const field of ["timestamp","startsAt","expiry"]){
    for(const value of ["2030-02-29T00:00:00+08:00","2030-13-01T00:00:00Z","2030-04-31T00:00:00Z",
      "2030-02-00T00:00:00Z","2030-01-01T24:00:00Z","2030-01-01T00:00:00","invalid",0]){
      const result=one([deal(1,9,{[field]:value}),deal(2,25)]);
      assert.equal(result.complete,false);
      assert.deepEqual(result.games[0].issues,["invalid_time"]);
      assert.deepEqual(result.games[0].offers.map(o=>o.shopId),[2]);
    }
  }
  assert(one([deal(1,25,{expiry:"2032-02-29T00:00:00+08:00"})]).complete);
});
