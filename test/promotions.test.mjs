import test from "node:test";
import assert from "node:assert/strict";
import {rpc,run} from "../src/core.mjs";
import {dealCache,gameInfo} from "../src/deal-cache.mjs";

const id="aaaa0000-0000-4000-8000-000000000001";
const second="aaaa0000-0000-4000-8000-000000000002";
const env={ITAD_API_KEY:"test-key",ITAD_ACCESS_TOKEN:"test-token"};
const now=Date.parse("2031-01-01T00:00:00Z");
const at=h=>new Date(now+3600000*h).toISOString();
const steam={id:61,name:"Steam"},gog={id:35,name:"GOG"};
const giveaway={id:123,title:"Free game",shop:gog,isMature:false,note:"Check eligibility",
  url:"https://example.org/claim?affiliate=keep",details:"https://example.org/details",
  publish:at(-1),expiry:at(2),games:[{id,title:"Game",drmFree:true,keys:[gog],assets:{ignored:1}}]};

test("giveaways use only the key, keep original links and advance over filtered raw pages",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const rows=[{...giveaway,isMature:true},{...giveaway,publish:at(1)},{...giveaway,expiry:at(0)},
    {...giveaway,expiry:"bad"},{...giveaway,url:"javascript:void(0)"},{...giveaway,expiry:null},giveaway];
  const send=(url,o)=>{
    const u=new URL(url),offset=Number(u.searchParams.get("offset"));
    assert.equal(u.pathname,"/giveaways/v1");
    assert.equal(u.searchParams.get("mature"),"false");
    assert.equal(u.searchParams.get("expired"),"false");
    assert(!u.searchParams.has("country"));
    assert.equal(o.method,"GET");
    assert.equal(o.headers.Authorization,undefined);
    assert.equal(o.headers["ITAD-API-Key"],env.ITAD_API_KEY);
    return Response.json(rows.slice(offset,offset+Number(u.searchParams.get("limit"))));
  };
  const page=offset=>run("giveaways",{limit:6,offset,expiresWithinHours:2},env,send);
  const first=await page(0);
  assert.deepEqual(first.results,[]);
  assert.equal(first.nextOffset,6);
  const last=await page(first.nextOffset);
  assert.equal(last.nextOffset,null);
  assert.equal(last.results[0].url,giveaway.url);
  assert.deepEqual(last.results[0].games,[{id,title:"Game",drmFree:true,keys:[gog]}]);
  assert.equal((await run("giveaways",{},env,send)).results.length,2);
  await assert.rejects(run("giveaways",{},env,()=>Response.json({rows})),/Invalid/);
});

function catalog(){
  const calls=[];
  const price={amount:30,currency:"USD"};
  const low={shop:steam,price,cut:50,timestamp:at(-1)};
  const data={
    "/lookup/id/shop/61/v1":{"app/1":id,"app/2":second},
    "/games/info/v2":{id,title:"Base game",tags:["Puzzle"],token:"private"},
    "/games/storelow/v2":[{id:id.toUpperCase(),lows:[low,{...low,shop:gog}]}],
    "/games/subs/v1":[{id,subs:[{id:1,name:"Service",leaving:at(1),secret:"omit"},
      {id:2,name:"Ended",leaving:at(0)},{id:3,name:"Other",leaving:null}]}],
    "/games/prices/v3":[{id,deals:[{shop:gog,price:{...price,amount:15},cut:60,drm:[gog]},
      {shop:steam,price,storeLow:price,cut:0,drm:[steam],expiry:at(1)}]}]
  };
  function send(url,o){
    const u=new URL(url);
    assert.equal(o.headers["ITAD-API-Key"],env.ITAD_API_KEY);
    assert.equal(o.headers.Authorization,undefined);
    if(u.pathname.includes("/games/")&&!u.pathname.includes("info")){
      assert.equal(o.method,"POST");
      assert.equal(u.searchParams.get("country"),"US");
    }
    calls.push({path:u.pathname,body:o.body&&JSON.parse(o.body)});
    const row=data[u.pathname];
    return row instanceof Response?row:Response.json(row);
  }
  const ctx={...env,dealCache:dealCache()};
  return {calls,data,ctx,call:(tool,args)=>run(tool,{country:"us",...args},ctx,send)};
}

test("details distinguish store lows, regional lows, subscriptions and current activation platforms",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {call}=catalog();
  const result=await call("game_details",{gameId:id,shops:[" steam "],drm:["Steam"],expiresWithinHours:1});
  assert.deepEqual(result.subscriptions,[{id:1,name:"Service",leaving:at(1)},{id:3,name:"Other",leaving:null}]);
  assert.deepEqual(result.storeLows.map(l=>l.shop),[steam]);
  assert.equal(result.offers[0].storeSignal,"at_low");
  assert.equal(result.offers[0].signal,"unknown");
  assert.equal(result.offers[0].cut,0);
  assert(!/private|omit/.test(JSON.stringify(result)));
});
test("store lows are batched once per currency market and optional data outages are distinct from no results",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {call,calls,data}=catalog();
  const result=await call("steam_prices",{appIds:[1,2,1],includeStoreLows:true,drm:["Steam"]});
  assert.deepEqual(calls.filter(c=>c.path.includes("storelow")).map(c=>c.body),[[id,second]]);
  assert.equal(result.results[0].prices.deals.length,1);
  assert.equal(result.results[0].storeLows.length,2);
  assert.deepEqual(result.results[1].storeLows,[]);
  data["/games/storelow/v2"]=[{id,lows:[{price:1}]}];
  data["/games/subs/v1"]=new Response("private",{status:503});
  const partial=await call("game_details",{gameId:id});
  assert.equal(partial.storeLows,null);
  assert.equal(partial.subscriptions,null);
  assert.equal(partial.offers.length,1);
  data["/games/subs/v1"]=[];
  assert.deepEqual((await call("game_details",{gameId:id})).subscriptions,[]);
});
test("bounded catalog cache reuses only public metadata for an hour",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {call,calls,ctx}=catalog();
  for(let n=0;n<2;n++)await call("game_details",{gameId:id});
  assert.equal(calls.filter(c=>c.path.includes("info")).length,1);
  assert.equal(calls.filter(c=>c.path.includes("prices")).length,2);
  assert.equal(calls.filter(c=>c.path.includes("subs")).length,2);
  assert(!/private|Service|deals/.test(JSON.stringify(await ctx.dealCache.read("info"))));
  t.mock.timers.tick(3600001);
  await call("game_details",{gameId:id});
  assert.equal(calls.filter(c=>c.path.includes("info")).length,2);
  let loads=0;
  const cache=gameInfo(async()=>{loads++;return {title:"Cached"};},ctx.dealCache);
  for(let n=0;n<130;n++)await Promise.all([cache.get(String(n)),cache.get(String(n))]);
  await cache.flush();
  assert.equal(loads,130);
  assert.equal((await ctx.dealCache.read("info")).value.length,128);
});
test("provider diagnostics identify only the static route, without query or response data",async()=>{
  const q={jsonrpc:"2.0",method:"tools/call",id:1,params:{name:"search_games",arguments:{query:"private-query"}}};
  const r=await rpc(q,env,()=>new Response("private-body",{status:429}));
  assert.equal(r.result.content[0].text,"ITAD HTTP 429");
  assert.equal(r.result._meta["gameshelf/route"],"/games/search/v1");
  assert(!/private|test-key/.test(JSON.stringify(r)));
  const {call,data}=catalog();
  data["/games/prices/v3"]=[{id:second,deals:[]}];
  await assert.rejects(call("steam_prices",{appIds:[1]}),/Invalid prices/);
});
test("unsupported filters and invalid budgets fail before sending credentials",async()=>{
  let requests=0;
  for(const [name,args] of [
    ["budget_picks",{currency:"CNY",budget:20,strategy:"constructor"}],
    ["giveaways",{country:"CN"}],["giveaways",{expiresWithinHours:0}],
    ["wishlist_deals",{shops:[]}],["waitlist_deals",{drm:[" "]}],
    ["game_details",{gameId:id,expiresWithinHours:1.5}],["steam_prices",{appIds:[1],includeStoreLows:"yes"}],
    ["steam_library",{recentOnly:true,unplayedOnly:true}],["steam_library",{recentOnly:1}]
  ])await assert.rejects(run(name,args,env,()=>requests++),/Invalid arguments/);
  assert.equal(requests,0);
});

test("invalid activities are counted separately, preserving good links and the raw cursor",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const broken={...giveaway,games:[{...giveaway.games[0],keys:null}]};
  const rows=[broken,giveaway,null,{...giveaway,isMature:true}];
  const r=await run("giveaways",{limit:4},env,()=>Response.json(rows));
  assert.deepEqual([r.results.map(x=>x.url),r.invalidCount,r.nextOffset],[[giveaway.url],2,4]);
});

test("optional batch records fail independently and signal partial data",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {data,call}=catalog();
  const lows=data["/games/storelow/v2"],bad={...lows[0].lows[0],timestamp:"2031-02-30T00:00:00Z"};
  lows.push({id:second,lows:[bad]});
  const r=await call("steam_prices",{appIds:[1,2],includeStoreLows:true});
  assert.equal(r.results[0].storeLows.length,2);
  assert.equal(r.results[0].storeLowsIncomplete,undefined);
  assert.equal(r.results[1].storeLows,null);
  lows[0].lows.push(bad);
  lows.pop();
  data["/games/subs/v1"][0].subs.push({id:9,name:"Unknown",leaving:"2031-01-02T00:00:00"});
  const partial=await call("game_details",{gameId:id});
  assert.deepEqual([partial.storeLows.length,partial.storeLowsIncomplete,partial.subscriptions.length,
    partial.subscriptionsIncomplete],[2,true,2,true]);
  data["/games/subs/v1"]={};
  assert.equal((await call("game_details",{gameId:id})).subscriptions,null);
});

test("offset and leap day deadlines are valid, impossible dates and local timestamps are excluded",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const {data,call}=catalog();
  const row=data["/games/prices/v3"][0];
  const times=["2031-01-01T01:00:00+01:00","2031-02-29T00:00:00Z","2032-02-30T00:00:00Z",
    "2032-02-29T00:00:00","2032-01-01T24:00:00Z","2032-02-29T00:00:00.100Z","2031-01-01T02:00:00+01:00"];
  row.deals=times.map(expiry=>({...row.deals[0],expiry}));
  const active=async args=>(await call("steam_prices",{appIds:[1],...args})).results[0].prices.deals.map(d=>d.expiry);
  assert.deepEqual(await active(),times.slice(-2));
  assert.deepEqual(await active({expiresWithinHours:1}),times.slice(-1));
});

test("an earlier market loses expired offers while waiting for a later market",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const r=await run("steam_prices",{appIds:[1],countries:["CN","US"]},env,url=>{
    if(url.includes("lookup"))return Response.json({"app/1":id});
    if(url.includes("country=US"))t.mock.timers.tick(3600000);
    return Response.json([{id,deals:[{price:{currency:"USD",amount:5},cut:10,expiry:at(1)}]}]);
  });
  assert(r.markets.every(m=>m.results[0].prices.deals.length===0));
});

test("overlapping stdio metadata reads keep both cache additions",async()=>{
  const cache=dealCache(),load=async()=>({title:"Game"});
  const a=gameInfo(load,cache),b=gameInfo(load,cache);
  await Promise.all([a.get(id),b.get(second)]);
  await Promise.all([a.flush(),b.flush()]);
  assert.deepEqual(new Set((await cache.read("info")).value.map(([key])=>key)),new Set([id,second]));
});
