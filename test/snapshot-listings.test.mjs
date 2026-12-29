import test from "node:test";
import assert from "node:assert/strict";
import {itadLinkProduct,observeListings} from "../src/snapshot-listings.mjs";
import {normalizeOfferBatch} from "../src/snapshot-offers.mjs";
import {id,deal} from "./helpers/snapshot-fixture.mjs";

const today=Date.parse("2035-05-08T09:00:00+08:00"),yesterday=today-86400000;
const link=(n,q="app=test")=>"https://itad.link/"+id(n)+"/?"+q;
const offer=(n,price=22,extra={})=>deal(37,price,{url:link(n),...extra});
function sample(at,deals,others=[]){
  const rows=[deals,others].map((deals,i)=>({id:id(i+1),deals}));
  const prices=normalizeOfferBatch(rows.map(x=>x.id),rows,{now:at});
  assert(prices.complete);
  const list={byGame:new Map(rows.map((g,i)=>[g.id,{appIds:[i+1]}]))};
  const run={prices,list};
  return {run,end:at,rounds:[{run}]};
}
function result(before,after,at=today){
  const current=sample(today,after),prior=sample(yesterday,before);
  const runs=JSON.stringify([current,prior]);
  const out=observeListings(current,prior,at);
  assert.equal(JSON.stringify([current,prior]),runs);
  return out.items.filter(r=>r.offer);
}
test("Listing evidence: raw HTTPS path and RFC UUID, preserving attribution verbatim",()=>{
  const url=link(1,"app=ab%2Fc&x=1&x=2+3&k=%E6%B5%8B");
  assert.equal(itadLinkProduct(url),id(1));
  assert.equal(itadLinkProduct("HTTPS://ITAD.LINK/"+id(1).toUpperCase()),id(1));
  assert.equal(itadLinkProduct("https://itad.link/"+id(1)+"/"),id(1));
  const [row]=result([offer(1,40)],[offer(1,22,{url})]);
  assert.deepEqual(row.identity,{source:"itad_link",linkProductId:id(1)});
  assert.equal(row.offer.url,url);
  for(const field of ["editionId","productId","packageId","license","renewal"])assert.equal(row.offer[field],null);
  assert.equal(row.listedDeltaMinor,-1800);
  assert(!("price" in row||"eligibility" in row||"reminder" in row||"labels" in row));
});

test("Listing evidence: unrelated hosts and paths, malformed links and unsupported formats remain unpaired",()=>{
  const u=link(1);
  for(const url of [null,u.replace("https","http"),u.replace("itad.link","other.invalid"),
    u.replace("itad.link","itad.link.example"),u.replace("link","link:443"),u.replace("itad.","itad.."),
    u.replace("link/","link/other/../"),u.replace("link/","link//"),u.replace("link/","link/./"),
    u.replace("link/","link/%2e/"),u.replace("link/","link/link/"),u.replace("/?","/extra?"),
    u.replace("itad.link","name@itad.link"),u.replace("link/","link\\"),u+"#test",u+"\n",u+"%ZZ",
    u.replace("4000","0000"),u.replace("8000","1000"),u.replace(id(1),"00000000-0000-0000-0000-000000000000"),
    "https://next.isthereanydeal.com/link/"+id(1)+"/","https://itad.link/?id="+id(1)]){
    assert.equal(itadLinkProduct(url),null,url);
    if(url?.startsWith("http:")){
      const p=normalizeOfferBatch([id(1)],[{id:id(1),deals:[offer(1,21,{url})]}]);
      assert.equal(p.complete,false);
      assert.deepEqual(p.games[0].issues,["invalid_url"]);
      continue;
    }
    const [r]=result([offer(1,41)],[offer(1,21,{url})]);
    assert.equal(r.reason,"identity_unknown",url);
    assert.equal(r.listedDeltaMinor,null);
  }
});

test("Listing evidence: crossovers, ties and reordering preserve every same-shop product",()=>{
  const a=[offer(5,21),offer(6,21),offer(7,33)];
  const b=[offer(7,18),offer(5,21),offer(6,45)];
  for(const before of [a,a.slice().reverse()])for(const after of [b,b.slice().reverse()]){
    const data=new Map(result(before,after).map(r=>[r.identity.linkProductId,r.listedDeltaMinor]));
    assert.deepEqual(data,new Map([[id(5),0],[id(6),2400],[id(7),-1500]]));
  }
});

test("Listing evidence: independent Steam and GOG activation prices and missing optional OS",()=>{
  const pair=(p,q)=>[offer(2,q,{drm:[{id:2,name:"GOG"}]}),offer(1,p,{drm:[{id:1,name:"Steam"}]})];
  assert.deepEqual(result(pair(30,20),pair(20,30)).map(r=>r.listedDeltaMinor).sort(),[-1000,1000]);
});

test("Listing evidence: distinct query strings stay visible but cannot multiply changes",()=>{
  const v=offer(1),w=offer(1,22,{url:link(1,"app=two")});
  const rows=result([offer(1,28),offer(1,28)],[v,v,w]);
  assert.equal(rows.length,2);
  assert.equal(rows.reduce((n,r)=>n+r.copies,0),3);
  assert.equal(rows.filter(r=>r.listedDeltaMinor===-600).length,1);
  assert.equal(rows.filter(r=>r.reason==="duplicate").length,1);
  assert.deepEqual(new Set(rows.map(r=>r.offer.url)),new Set([v.url,w.url]));
});

for(const [field,e] of Object.entries({
  activation:{drm:[{id:1}]},platform:{platforms:[{id:3}]},license:{license:"subscription"},
  renewal:{renewal:{period:"month",price:{currency:"CNY",amount:9}}},voucher:{voucher:"SIM"},
  expiry:{expiry:new Date(today+60000).toISOString()},edition:{editionId:77},package:{packageId:"sub/10"},product:{productId:44}
}))test("Listing evidence: "+field+" difference and duplicate veto in both directions",()=>{
  const a=offer(1,20,e),b=offer(1,30);
  for(const [x,y] of [[a,b],[b,a]]){
    const [changed]=result([x],[y]);
    assert.equal(changed.listedDeltaMinor,null);
    assert.match(changed.reason,/^(conditions|identity)_changed$/);
    const mixed=result([x,offer(2)],[x,y,offer(2)]);
    assert(mixed.filter(r=>r.identity.linkProductId===id(1)).every(r=>r.reason==="identity_conflict"));
    assert.equal(mixed.find(r=>r.identity.linkProductId===id(2)).listedDeltaMinor,0);
    assert.equal(result([x,y],[y])[0].reason,"previous_conflict");
  }
});
test("Listing evidence: same UUID at two amounts, another seller or game, changed mapping and changed UUID",()=>{
  assert(result([offer(1)],[offer(1),offer(1,20)]).every(r=>r.quoteStatus==="conflict"));
  assert.equal(result([offer(1)],[deal(99,13,{url:link(1)})])[0].reason,"reassigned");
  assert.equal(result([offer(1)],[offer(2)])[0].reason,"unmatched");
  const now=sample(today,[offer(1)]),prior=sample(yesterday,[],[offer(1)]);
  assert.equal(observeListings(now,prior,today).items[0].reason,"reassigned");
  const other=sample(yesterday,[offer(1)]);
  other.run.list.byGame.get(id(1)).appIds=[33];
  assert.equal(observeListings(now,other,today).items[0].reason,"mapping_changed");
  const both=sample(today,[offer(1)],[offer(1)]);
  assert(observeListings(both,prior,today).items.every(r=>r.reason==="identity_conflict"));
});
test("Listing evidence: typed explicit identities and contradictory link bindings",()=>{
  const fields={editionId:"deluxe",packageId:5};
  const [r]=result([offer(1,30,{...fields,url:null})],[offer(1,21,{...fields,url:null})]);
  assert.deepEqual(r.identity,{source:"explicit",linkProductId:null});
  assert.equal(r.listedDeltaMinor,-900);
  assert.equal(result([offer(1,30,fields)],[offer(1,20,{...fields,packageId:"5"})])[0].listedDeltaMinor,null);
  assert(result([offer(1,30,fields)],[offer(1,20,fields),offer(2,22,fields)]).every(r=>r.reason==="identity_conflict"));
});
test("Listing evidence: expiry, starts, future reporting and discount contradictions",()=>{
  const time=ms=>new Date(ms).toISOString();
  for(const options of [{expiry:time(today)},{startsAt:time(today+1)},{timestamp:time(today+1)},
    {expiry:time(today+1)},{cut:3}]){
    const [r]=result([offer(1,25,options)],[offer(1,20,options)],today+1);
    assert.notEqual(r.quoteStatus,"confirmed");
    assert.equal(r.listedDeltaMinor,null);
  }
});
test("Listing evidence: another round may veto terms but never supply or replace prices",()=>{
  const a=sample(today,[offer(1,22)]),b=sample(yesterday,[offer(1,33)]);
  a.rounds.push(sample(today-5,[offer(1,20)]));
  assert.equal(observeListings(a,b,today).items[0].listedDeltaMinor,-1100);
  b.rounds.push(sample(yesterday-1,[offer(1,20,{license:"subscription"})]));
  assert.equal(observeListings(a,b,today).items[0].reason,"previous_conflict");
});

// Vary one normalized price field at a time. In particular both cuts
// below are permitted rounding choices for 20.25 out of 50.
for(const field of ["amount","regular","cut","status","voucher","explicit"])
test("Listing evidence: conflicting "+field+" in one non-selected response",()=>{
  const extra=field==="explicit"?{url:null,editionId:3,packageId:42}:{};
  const make=(amount,overrides)=>offer(1,amount,{...extra,...overrides});
  for(const prior of [false,true]){
    const now=sample(today,[make(20),offer(2,25)]);
    const old=sample(yesterday,[make(30),offer(2,30)]);
    const end=(prior?yesterday:today)-60000;
    const first=make(20.25,{cut:60});
    const second=make(20.25,{cut:60,...{
      amount:{price:{amount:20.24,currency:"CNY"}},
      regular:{regular:{amount:50.01,currency:"CNY"}},
      cut:{cut:59},status:{timestamp:new Date(end+1).toISOString()},
      voucher:{voucher:"SPRING"},explicit:{price:{amount:20.26,currency:"CNY"}}
    }[field]});
    const target=prior?old:now;
    target.rounds.push(sample(end,[first,first,second]));
    for(const order of [target.rounds,target.rounds.slice().reverse()]){
      const out=observeListings({...now,rounds:prior?now.rounds:order},
        {...old,rounds:prior?order:old.rounds},today);
      const a=out.items.find(r=>r.offer?.priceMinor===2000);
      assert.equal(a.reason,prior?"previous_conflict":"identity_conflict");
      assert.deepEqual([a.previousListedMinor,a.listedDeltaMinor],[null,null]);
      assert.equal(out.items.find(r=>r.offer?.priceMinor===2500).listedDeltaMinor,-500);
      assert.deepEqual([out.counts.observed,out.counts.lower,out.counts.same,out.counts.higher],[1,1,0,0]);
    }
  }
});
