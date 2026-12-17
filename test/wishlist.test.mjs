import test from "node:test";
import assert from "node:assert/strict";
import {run} from "../src/core.mjs";
import {dealCache} from "../src/deal-cache.mjs";
import {currentDeals} from "../src/deals.mjs";

const id = n => "aa000000-0000-4000-8000-" + String(n).padStart(12,"0");
const offer = {price:{currency:"CNY",amount:10},cut:50,url:"https://example.test/buy?affiliate=keep"};
const apps = (count,start=1) => Array.from({length:count},(_,i)=>({appid:i+start}));

function fixture({size=2,count=2,cache=dealCache()}={}) {
  const env = {STEAM_ID64:"76561190000000000", STEAM_API_KEY:"fixture",
    ITAD_ACCESS_TOKEN:"fixture",ITAD_API_KEY:"fixture",dealCache:cache};
  const data = {library:apps(size-count,count+1),wishes:apps(count),wait:[],collection:[],
    mapping:key=>id(key.slice(4)).toUpperCase(), prices:ids=>ids.map(id=>({id,deals:[offer]}))};
  const calls = [];
  let active=0, peak=0;
  async function send(url,init) {
    const path=new URL(url).pathname;
    const keys=init.body?JSON.parse(init.body):[];
    calls.push({path,keys});
    peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    if(path.includes("GetWishlist"))return Response.json({response:{items:data.wishes}});
    if(path.includes("GetOwnedGames")){
      assert.equal(new URL(url).searchParams.get("include_appinfo"),"0");
      return Response.json({response:{games:data.library}});
    }
    if(path.includes("/lookup/"))return Response.json(Object.fromEntries(keys.map(k=>[k,data.mapping(k)])));
    if(path.includes("/prices/"))return Response.json(data.prices(keys));
    if(path.includes("/info/"))return Response.json({title:"Title"});
    if(path.includes("/waitlist/"))return Response.json(data.wait);
    if(path.includes("/collection/"))return data.collection===null?
      new Response(null,{status:403}):Response.json(data.collection);
    throw Error("Unexpected API");
  }
  const call=(name,args={})=>run(name,args,env,send);
  return {data,calls,env,call,page:args=>call("wishlist_deals",args),peak:()=>peak};
}

test("both wishlist tools reject bad or expired offers before counting missing prices",async()=>{
  const {call,data}=fixture({size:0,count:0});
  const bad=[null,{cut:70},{...offer,expiry:"2000-01-01T00:00:00Z"},
    {...offer,expiry:"bad"},{...offer,cut:101},{...offer,cut:-1},{...offer,cut:"50"},
    {...offer,price:{currency:"CNY",amount:-1}},{...offer,price:{currency:"?",amount:10}}];
  const valid={...offer,expiry:null};
  const rows=[[],bad,[...bad,valid],[{...offer,cut:0}],[{...offer,cut:10}],null];
  data.wait=apps(7).map(({appid})=>({id:id(appid),title:"Game "+appid}));
  data.prices=()=>rows.map((deals,i)=>({id:id(i+1).toUpperCase(),deals}));
  const itad=await call("waitlist_deals",{minCut:30});
  assert.deepEqual(itad.missing,[1,2,6,7].map(id));
  assert.deepEqual(itad.results.map(g=>g.deals),[[valid]]);
  const merged=await call("wishlist_deals",{minCut:30});
  assert.equal(merged.missingPrices,4);
  assert.equal(merged.matched,1);
  assert.equal(merged.games[0].offers[0].url,offer.url);
  const filtered=await call("wishlist_deals",{currency:"USD"});
  assert.equal(filtered.missingPrices,4);
  assert.equal(filtered.matched,0);
  const now=Date.parse("2030-01-01T00:00:00Z");
  const ending={...offer,expiry:new Date(now).toISOString()};
  assert.deepEqual(currentDeals({deals:[ending]},now),[]);
  assert.deepEqual(currentDeals({deals:[ending]},now-1),[ending]);
});

test("UUID case is immaterial to ownership, pricing, exclusion and details",async()=>{
  const {call,data}=fixture();
  data.collection=[{game:{id:id(1)}}];
  data.wait=[{id:id(1).toUpperCase()}];
  data.prices=keys=>keys.map(k=>({id:k.toUpperCase(),deals:[offer,{cut:50}]}));
  const owned=await call("check_ownership",{appIds:[1]});
  assert.equal(owned.results[0].status,"itad_collection");
  assert.equal((await call("waitlist_deals")).excludedOwned,1);
  assert.equal((await call("wishlist_deals")).excludedOwned,1);
  assert.deepEqual((await call("steam_prices",{appIds:[1]})).results[0].prices.deals,[offer]);
  assert.equal((await call("game_details",{gameId:id(1).toUpperCase()})).offers.length,1);
  data.mapping=()=>id(1);
  data.collection=[{id:id(1).toUpperCase()}];
  assert.equal((await call("check_ownership",{appIds:[1]})).results[0].inCollection,true);
});

test("5,000 total Steam IDs with one wish stay under the Worker request budget",async()=>{
  const {page,calls}=fixture({size:5000,count:1});
  assert.equal((await page({limit:1})).matched,1);
  assert.equal(calls.length,16);
});

test("10,000 IDs and 2,000 wishes fit on Workers Free with bounded concurrency and stable paging",async()=>{
  const {page,calls,peak}=fixture({size:10000,count:2000});
  const first=await page();
  assert.equal(first.matched,2000);
  assert.equal(first.nextOffset,20);
  assert.equal(calls.length,40);
  assert.equal(peak(),2);
  for(const {path,keys} of calls)assert(keys.length<=(path.includes("/lookup/")?500:200));
  calls.length=0;
  const next=await page({offset:first.nextOffset});
  assert.equal(next.games[0].id,id(21));
  assert.equal(calls.length,10);
  assert(!calls.some(c=>c.keys.length));
});

test("size limits fail explicitly before an oversized lookup or price request",async()=>{
  const large=fixture({size:10001,count:1});
  await assert.rejects(large.page(),/Steam list too large/);
  assert(!large.calls.some(c=>c.keys.length));
  const many=fixture({size:2001,count:2001});
  await assert.rejects(many.page(),/Wishlist too large/);
  assert(!many.calls.some(c=>c.path.includes("/prices/")));
});

test("paging respects live ownership, changed filters, new apps and revoked grants",async()=>{
  const {data,calls,page}=fixture({size:3,count:3});
  const prices=()=>calls.filter(c=>c.path.includes("/prices/")).length;
  await page({limit:1});
  await page({limit:1,offset:1});
  assert.equal(prices(),1);
  data.collection=[{id:id(1)}];
  const changed=await page({limit:1,offset:1});
  assert.equal(changed.games[0].id,id(3));
  assert.equal(prices(),2);
  assert.equal((await page({offset:1,minCut:60})).matched,0);
  await page({offset:1,country:"US"});
  await page({country:"US"});
  assert.equal(prices(),5);
  data.library.push({appid:4});
  await page({offset:1,country:"US"});
  assert.deepEqual(calls.filter(c=>c.path.includes("/lookup/")).at(-1).keys,["app/4"]);
  data.collection=null;
  await assert.rejects(page({offset:1,country:"US"}),/403/);
});

test("price cache respects earliest expiry, snapshot TTL and mapping TTL",async t=>{
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const {data,calls,page}=fixture();
  const expiry=new Date(now+1000).toISOString();
  data.prices=keys=>keys.map(id=>({id,deals:[{...offer,expiry}]}));
  await page({limit:1});
  now+=1000;
  const expired=await page({offset:1});
  assert.equal(expired.missingPrices,2);
  now+=60000;
  data.prices=keys=>keys.map(id=>({id,deals:[offer]}));
  assert.equal((await page({offset:1})).matched,2);
  assert.equal(calls.filter(c=>c.path.includes("/lookup/")).length,1);
  now+=6*3600000;
  await page({offset:1});
  assert.equal(calls.filter(c=>c.path.includes("/lookup/")).length,2);
});

test("a broken optional cache falls back to live checks and never hides missing IDs",async()=>{
  const broken=()=>{throw Error("D1 unavailable");};
  const {data,page}=fixture({cache:dealCache({get:broken,put:broken})});
  data.mapping=k=>k==="app/1"?null:id(2);
  const result=await page({offset:1});
  assert.equal(result.unmapped,1);
  assert.equal(result.matched,1);
});
