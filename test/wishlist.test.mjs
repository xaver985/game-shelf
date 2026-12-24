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
    info:key=>({title:"Title"}),mapping:key=>id(key.slice(4)).toUpperCase(), prices:ids=>ids.map(id=>({id,deals:[offer]}))};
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
    if(path.includes("/info/")){
      const item=data.info(new URL(url).searchParams.get("id"));
      return item===null?new Response(null,{status:404}):item instanceof Response?item:Response.json(item);
    }
    if(path.includes("/waitlist/"))return Response.json(data.wait);
    if(path.includes("/collection/"))return data.collection===null?
      new Response(null,{status:403}):Response.json(data.collection);
    throw Error("Unexpected API");
  }
  const call=(name,args={})=>run(name,args,env,send);
  return {data,calls,env,send,call,page:args=>call("wishlist_deals",args),peak:()=>peak};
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

test("both lists filter games, DLC, soundtracks and demos using type, title and tags",async()=>{
  const {data,call}=fixture({count:0,size:0});
  const titles=["Game","Game DLC","游戏原声带","Game Demo","Bonus","Season pass","Game (Demo)","Base"];
  data.wait=titles.map((title,i)=>({id:id(i+1),title}));
  data.info=key=>{
    const i=Number(key.slice(-2))-1;
    return {title:titles[i],type:i===5?"dlc":"game",tags:i===4?["Soundtrack"]:["Strategy"]};
  };
  for(const name of ["wishlist_deals","waitlist_deals"]){
    const result=await call(name,{excludeDlc:true,excludeSoundtracks:true,excludeDemos:true});
    assert.deepEqual((result.games??result.results).map(g=>g.title),["Game","Base"]);
    const dlc=await call(name,{types:["dlc"]});
    assert.deepEqual((dlc.games??dlc.results).map(g=>g.title),["Game DLC","Season pass"]);
  }
});

test("combined metadata filters use the selected review source and inclusive years, with explicit missing info",async()=>{
  const {data,page}=fixture({count:5,size:5});
  data.info=key=>{
    const i=Number(key.slice(-1));
    return i===5?null:{title:"Title "+i,type:"game",releaseDate:i===2?"2020-02-01":"2021-01-01",
      tags:i===3?["Simulation"]:["RPG"],reviews:[{source:"Steam",score:75},{source:"Metascore",score:i===4?null:90}]};
  };
  const filters={minScore:90,yearFrom:2021,yearTo:2021,genres:["rpg","strategy"],gamesOnly:true};
  assert.equal((await page(filters)).matched,0);
  const r=await page({...filters,scoreSource:"Metascore"});
  assert.equal(r.unavailable,1);
  assert.equal(r.matched,1);
  assert.equal(r.games[0].id,id(1));
  assert.equal(r.games[0].score,90);
  assert.equal(r.games[0].releaseYear,2021);
});

test("metadata pagination advances even when a filtered page is empty and respects the Worker budget",async()=>{
  const {page,data,calls}=fixture({size:10000,count:2000});
  data.info=key=>({title:"Title",type:key===id(10)?"game":"dlc"});
  const first=await page({limit:50,gamesOnly:true});
  assert.equal(first.games.length,0);
  assert.equal(first.matched,null);
  assert.equal(first.nextOffset,9);
  assert.equal(calls.length,43);
  const second=await page({limit:50,gamesOnly:true,offset:first.nextOffset});
  assert.deepEqual(second.games.map(g=>g.id),[id(10)]);
  assert.equal(second.nextOffset,29);
});

test("budget picks maximize count using exact currency units, omit known purchases and keep affiliate URLs",async()=>{
  const {data,call}=fixture({size:6,count:6});
  data.collection=[{id:id(1)}];
  data.prices=keys=>keys.map(key=>{
    const i=Number(key.slice(-1));
    return {id:key,deals:[
      {...offer,price:{currency:"USD",amount:0.01}},
      {...offer,price:{currency:"CNY",amount:[0,0,0.3,0.2,0.1,0,0.08][i]},expiry:i===6?"2000-01-01":null}
    ]};
  });
  const plan=await call("budget_picks",{budget:0.30,currency:"CNY"});
  assert.deepEqual(plan.games.map(g=>g.id),[id(5),id(4),id(3)]);
  assert.equal(plan.games[2].offers[0].url,offer.url);
  assert.equal(plan.total,0.30);
  assert.equal(plan.remaining,0);
  assert.equal(plan.excludedOwned,1);
  assert.equal(plan.nextRequest,null);
  assert.equal((await call("budget_picks",{budget:0,currency:"CNY"})).games.length,1);
  assert.equal((await call("budget_picks",{budget:100,currency:"CNY",maxGames:1})).games.length,1);
  assert.equal((await call("budget_picks",{budget:100,currency:"EUR"})).games.length,0);
});

test("budget continuation carries only the unspent amount and available slots",async()=>{
  const {data,call}=fixture({size:24,count:24});
  data.info=key=>({title:"Title",type:key===id(1)||key===id(22)?"game":"dlc"});
  const first=await call("budget_picks",{currency:"CNY",budget:25,maxGames:3,gamesOnly:true});
  assert.deepEqual(first.games.map(g=>g.id),[id(1)]);
  assert.equal(first.nextRequest.budget,15);
  assert.equal(first.nextRequest.maxGames,2);
  const second=await call("budget_picks",first.nextRequest);
  assert.deepEqual(second.games.map(g=>g.id),[id(22)]);
  assert.equal(second.remaining,5);
  assert.equal(second.nextRequest,null);
});

test("title filters keep games named DLC Quest or Demo Quest and recognize edition labels",async()=>{
  const titles=["DLC Quest","Demo Quest","Game - DLC 1","Game [OST]","Game: Demo Version","标题 试玩版","Game (Soundtrack)"];
  const {data,page}=fixture({size:titles.length,count:titles.length});
  data.info=key=>({title:titles[Number(key.slice(-2))-1],type:"game"});
  const base=await page({gamesOnly:true});
  assert.deepEqual(base.games.map(g=>g.title),titles.slice(0,2));
  const individual=await page({excludeDlc:true});
  assert.deepEqual(individual.games.map(g=>g.title),titles.filter((_,i)=>i!==2));
  assert.deepEqual((await page({types:["demo"]})).games.map(g=>g.title),titles.slice(4,6));
});

test("shop, activation and time constraints precede cheapest selection without extra metadata calls",async t=>{
  const now=Date.parse("2032-01-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"],now});
  const {data,call,calls}=fixture();
  const shop={name:"Store"},drm=[{name:"Steam"}],expiry=new Date(now+3600000).toISOString();
  const wanted={...offer,shop,drm,expiry};
  const cheap={...wanted,price:{currency:"CNY",amount:1}};
  data.wait=[1,2].map(n=>({id:id(n),title:"Game"}));
  data.prices=keys=>keys.map(id=>({id,deals:[{...cheap,shop:{name:"Other"}},
    {...cheap,drm:[],platforms:drm},{...cheap,expiry:null},wanted]}));
  const args={shops:["STORE","Seller"],drm:["steam"],expiresWithinHours:1};
  assert.equal((await call("wishlist_deals",args)).games[0].offers[0].amount,10);
  assert.deepEqual((await call("waitlist_deals",args)).results[0].deals,[wanted]);
  assert.equal((await call("budget_picks",{...args,currency:"CNY",budget:9})).games.length,0);
  assert(!calls.some(c=>c.path.includes("/info/")));
  await call("wishlist_deals",{shops:["Other"]});
  assert.equal((await call("wishlist_deals",{shops:["Store"],drm:["GOG"],offset:1})).matched,0);
  t.mock.timers.tick(3600000);
  const result=await call("wishlist_deals",{...args,offset:1});
  assert.deepEqual([result.matched,result.missingPrices],[0,0]);
});

test("budget priorities sort reproducibly and skip offers too costly for the remaining balance",async t=>{
  const now=Date.parse("2032-01-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"],now});
  const {data,call}=fixture({size:4,count:4});
  const money=amount=>({currency:"CNY",amount});
  data.prices=keys=>keys.map(key=>{
    const n=Number(key.slice(-1));
    return {id:key,historyLow:{all:money(n===3?6:1)},deals:[{
      cut:[0,10,90,60,30][n],price:money([0,2,8,6,4][n]),expiry:n===4?new Date(now+5000).toISOString():null
    }]};
  });
  for(const [strategy,list] of [["count",[1,4]],["low",[3,1]],["expiry",[4,1]],["discount",[2,1]]]){
    const result=await call("budget_picks",{currency:"CNY",strategy,budget:10});
    assert.deepEqual(result.games.map(g=>g.id),list.map(id));
    assert.equal(result.strategy,strategy);
    assert(result.remaining>=0);
  }
});
test("a smaller follow-up budget cannot shift a discount cursor or hide later cheap matches",async()=>{
  const {data,call}=fixture({size:23,count:23});
  data.info=key=>({title:"Title",type:key===id(1)||key===id(23)?"game":"dlc"});
  data.prices=keys=>keys.map(key=>({id:key,deals:[{...offer,cut:100-Number(key.slice(-2)),
    price:{currency:"CNY",amount:key===id(23)?2:8}}]}));
  const first=await call("budget_picks",{currency:"CNY",budget:10,maxGames:2,gamesOnly:true,strategy:"discount"});
  assert.deepEqual(first.games.map(g=>g.id),[id(1)]);
  assert.equal(first.nextRequest.strategy,"discount");
  assert.equal(first.nextRequest.budget,2);
  const last=await call("budget_picks",first.nextRequest);
  assert.deepEqual(last.games.map(g=>g.id),[id(23)]);
  assert.equal(last.nextRequest,null);
  assert.equal(last.remaining,0);
});
test("metadata pages share details without caching ownership or current prices",async()=>{
  const {data,call,calls}=fixture();
  data.info=()=>({title:"Title",type:"game"});
  await call("wishlist_deals",{gamesOnly:true});
  data.collection=[{id:id(1)}];
  const page=await call("waitlist_deals",{gamesOnly:true});
  assert.equal(page.total,0);
  assert.equal((await call("wishlist_deals",{gamesOnly:true})).excludedOwned,1);
  await call("game_details",{gameId:id(2)});
  assert.equal(calls.filter(c=>c.path.includes("/info/")).length,2);
  assert.equal(calls.filter(c=>c.path.includes("/prices/")).length,3);
});

const baseTime=Date.parse("2032-01-01T00:00:00Z");
const after=ms=>new Date(baseTime+ms).toISOString();

test("rolling expiry windows invalidate plans when a candidate enters or leaves between pages",async t=>{
  t.mock.timers.enable({apis:["Date"],now:baseTime});
  for(const edge of [1000,3601000]){
    t.mock.timers.setTime(baseTime);
    const {data,call}=fixture({size:24,count:24});
    data.prices=keys=>keys.map(key=>({id:key,deals:[{...offer,expiry:after(key===id(1)?edge:1800000)}]}));
    data.info=key=>({title:"Title",type:key>=id(20)?"game":"dlc"});
    const first=await call("budget_picks",{currency:"CNY",budget:100,maxGames:3,gamesOnly:true,expiresWithinHours:1});
    assert.match(first.nextRequest.snapshotId,/^[0-9a-f]{64}$/);
    const stable=await call("budget_picks",first.nextRequest);
    assert.deepEqual([...first.games,...stable.games].map(g=>g.id),[20,21,22].map(id));
    assert.equal(stable.remaining,70);
    t.mock.timers.tick(2000);
    const changed=await call("budget_picks",first.nextRequest);
    assert.equal(changed.status,"plan_changed");
    assert.deepEqual([changed.restartRequired,changed.games,changed.total,changed.remaining,changed.nextRequest],
      [true,[],0,first.remaining,null]);
  }
});

test("same IDs with changed offers or strategy require a fresh plan after cache expiry",async t=>{
  t.mock.timers.enable({apis:["Date"],now:baseTime});
  const {data,call}=fixture({size:23,count:23});
  data.info=()=>({title:"DLC",type:"dlc"});
  const first=await call("budget_picks",{currency:"CNY",budget:50,gamesOnly:true});
  const {snapshotId,...legacy}=first.nextRequest;
  assert((await call("budget_picks",legacy)).restartRequired);
  assert((await call("budget_picks",{...first.nextRequest,strategy:"low"})).restartRequired);
  t.mock.timers.tick(60001);
  data.prices=keys=>keys.map(key=>({id:key,deals:[{...offer,voucher:"NEW"}]}));
  assert((await call("budget_picks",first.nextRequest)).restartRequired);
});

test("only affordable prices in exact currency units count, including at zero budget",async()=>{
  for(const [currency,step] of [["JPY",1],["CNY",0.01],["KWD",0.001]]){
    const {data,call}=fixture({size:4,count:4});
    data.info=()=>({title:"Base",type:"game"});
    data.prices=keys=>keys.map((id,i)=>({id,deals:[{...offer,price:{amount:[0,step,step/2,2*step][i],currency}}]}));
    for(const budget of [0,step]){
      const r=await call("budget_picks",{currency,budget,gamesOnly:true});
      assert.deepEqual([r.priceMatches,r.inspected,r.total,r.remaining],[budget?2:1,budget?2:1,budget,0]);
    }
  }
});

test("equal prices and cuts prefer earlier known expiry, then stable store and offer IDs",async t=>{
  t.mock.timers.enable({apis:["Date"],now:baseTime});
  const {data,call}=fixture();
  const options=[{...offer,expiry:after(5000)},{...offer,expiry:null},
    ...[["B",2],["Z",1],["A",1]].map(([suffix,id])=>({...offer,shop:{id,name:"Shop"},url:offer.url+suffix,expiry:after(1000)}))];
  data.prices=()=>[{id:id(1),deals:options},{id:id(2),deals:[{...offer,expiry:after(2000)}]}];
  for(let n=0;n<2;n++){
    const result=await call("budget_picks",{budget:10,currency:"CNY",strategy:"expiry"});
    assert.equal(result.games[0].id,id(1));
    assert.equal(result.games[0].offers[0].url,offer.url+"A");
    options.reverse();
  }
});

test("deadlines are rechecked after metadata, title lookup and cache writes before returning totals",async t=>{
  t.mock.timers.enable({apis:["Date"],now:baseTime});
  for(const name of ["budget_picks","wishlist_deals","waitlist_deals","game_details"]){
    t.mock.timers.setTime(baseTime);
    const cache=dealCache(),write=cache.write;
    cache.write=async(...args)=>{await write(...args);if(args[0]==="info")t.mock.timers.tick(2000);};
    const {data,call}=fixture({size:1,count:1,cache});
    data.info=()=>({title:"Base",type:"game"});
    data.prices=keys=>keys.map(id=>({id,deals:[{...offer,expiry:after(1000)}]}));
    if(name==="waitlist_deals")data.wait=[{id:id(1)}];
    const args=name==="game_details"?{appId:1}:name==="budget_picks"?{budget:25,currency:"CNY",gamesOnly:true}:
      name==="waitlist_deals"?{gamesOnly:true}:{};
    const r=await call(name,args);
    assert.deepEqual(r.games??r.results??r.offers,[]);
    if(name==="budget_picks")assert.deepEqual([r.restartRequired,r.total,r.remaining,r.nextRequest],[true,0,25,null]);
  }
});

test("invalid individual metadata is skipped but authorization, transport and throttling still fail",async()=>{
  const {data,call,env}=fixture();
  data.info=key=>key===id(1)?{title:" ",type:"game"}:{title:"Good",type:"game"};
  const r=await call("wishlist_deals",{gamesOnly:true});
  assert.deepEqual([r.unavailable,r.games.map(g=>g.id)],[1,[id(2)]]);
  assert.equal((await env.dealCache.read("info")).value.length,1);
  await assert.rejects(call("game_details",{gameId:id(1)}),/Invalid game information/);
  for(const status of [403,429,0]){
    data.info=()=>{if(!status)throw Error("network");return new Response(null,{status});};
    await assert.rejects(call("wishlist_deals",{gamesOnly:true}),status?new RegExp("HTTP "+status):/connection failed/);
  }
});

test("a failed refresh never reuses stale prices and the snapshot catches cross-request changes",async()=>{
  const saved=new Map();
  let fail=false;
  const store={get:k=>saved.get(k),put(k,v){if(fail)throw Error();saved.set(k,v);}};
  const {data,page}=fixture({cache:dealCache(store)});
  await page({limit:1});
  fail=true;
  data.prices=keys=>keys.map(key=>({id:key,deals:[{...offer,cut:key===id(2)?90:50}]}));
  const fresh=await page({limit:1});
  assert.equal(fresh.games[0].id,id(2));
  const args={offset:fresh.nextOffset,limit:1,snapshotId:fresh.snapshotId};
  assert.equal((await page(args)).games[0].id,id(1));
  const other=fixture({cache:dealCache(store)});
  const r=await other.page(args);
  assert.deepEqual([r.restartRequired,r.games,r.nextOffset],[true,[],null]);
  await assert.rejects(page({...args,snapshotId:"bad"}),/Invalid arguments/);
});

test("seller and DRM cache keys ignore case, whitespace, Unicode width, duplicates and order",async()=>{
  const {data,page,calls}=fixture();
  data.prices=keys=>keys.map(id=>({id,deals:[{...offer,shop:{name:"Store"},drm:[{name:"Steam"}]}]}));
  const first=await page({limit:1,shops:["Store","Other"],drm:["ＳＴＥＡＭ"]});
  const next=await page({limit:1,offset:1,snapshotId:first.snapshotId,shops:["other"," STORE ","store"],drm:["Steam","steam"]});
  assert.equal(next.games[0].id,id(2));
  assert.equal(calls.filter(c=>c.path.includes("prices")).length,1);
});

test("maximum wishlist leaves room for both private retries before scheduling metadata",async()=>{
  const {data,env,send,calls}=fixture({size:10000,count:2000});
  data.info=()=>({title:"Base",type:"game"});
  env.getAccess=async rejected=>rejected?"fresh":"old";
  const stats={};
  const r=await run("wishlist_deals",{gamesOnly:true,limit:50},env,(url,options)=>{
    if(options.headers?.Authorization==="Bearer old")return new Response(null,{status:401});
    return send(url,options);
  },stats);
  assert.deepEqual([stats.requests,stats.failedRequests,stats.retries],[43,2,2]);
  assert.equal(calls.filter(c=>c.path.includes("/info/")).length,7);
  assert.deepEqual([r.inspected,r.nextOffset,r.games.length],[7,7,7]);
});

test("an oversized price refresh invalidates the previous order and the next call can cache again",async()=>{
  const {data,env,send}=fixture();
  const page=async offset=>{
    const stats={};
    const result=await run("wishlist_deals",{offset,limit:1},env,send,stats);
    return [result.games[0].id,stats.priceHits,stats.priceMisses,stats.cacheOversize,stats.cacheWriteErrors];
  };
  assert.deepEqual(await page(0),[id(1),0,0,0,0]);
  assert.deepEqual(await page(1),[id(2),1,0,0,0]);
  let voucher="券".repeat(420000); // UTF-8 bytes, not JS string length
  data.prices=keys=>keys.map(key=>({id:key,deals:[{...offer,cut:key===id(2)?90:50,voucher:key===id(2)?voucher:""}]}));
  assert.deepEqual(await page(0),[id(2),0,0,1,0]);
  voucher="short";
  assert.deepEqual(await page(1),[id(1),0,1,0,0]);
  assert.deepEqual(await page(1),[id(1),1,0,0,0]);
});
