import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {rpc} from "../src/core.mjs";
import {mapTwo} from "../src/requests.mjs";
import {dealCache} from "../src/deal-cache.mjs";

const id="aa000000-0000-4000-8000-000000000001";
const env={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"private-key",ITAD_API_KEY:"private-key"};
async function call(name,args,send,config=env){
  const {result}=await rpc({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}},config,send);
  const stats=result._meta["gameshelf/performance"];
  assert(Object.values(stats).every(n=>Number.isSafeInteger(n)&&n>=0));
  assert(!JSON.stringify(result._meta).includes("private"));
  return {result,stats,data:result.isError?null:JSON.parse(result.content[0].text)};
}

test("two slots keep moving around a slow task and preserve input order",async()=>{
  const first=Promise.withResolvers(),started=[];
  let active=0,peak=0;
  const pending=mapTwo([1,2,3,4],async n=>{
    started.push(n);
    peak=Math.max(++active,peak);
    if(n===1)await first.promise;
    active--;
    return n;
  });
  await tick();
  assert.deepEqual(started,[1,2,3,4]);
  assert.equal(peak,2);
  first.resolve();
  assert.deepEqual(await pending,[1,2,3,4]);
  assert.deepEqual(await mapTwo([],assert.fail),[]);
});

test("a failed batch stops queuing new work while another slot finishes",async()=>{
  const other=Promise.withResolvers(),started=[];
  const pending=mapTwo([1,2,3],async n=>{
    started.push(n);
    if(n===1)throw Error("throttled");
    await other.promise;
  });
  await assert.rejects(pending,/throttled/);
  other.resolve();
  await tick();
  assert.deepEqual(started,[1,2]);
});

test("parallel private list reads share one token and one refresh, counting both retries",async()=>{
  const authorizations=[],headers=[];
  const config={...env,getAccess:async rejected=>{
    authorizations.push(rejected);
    return rejected?"private-new":"private-old";
  }};
  const {stats,data}=await call("wishlist_deals",{},async(url,opts)=>{
    if(url.includes("GetOwnedGames"))return Response.json({response:{game_count:0}});
    if(url.includes("GetWishlist"))return Response.json({response:{items:[]}});
    const auth=opts.headers.Authorization;
    headers.push(auth);
    return auth==="Bearer private-old"?new Response(null,{status:401}):Response.json([]);
  },config);
  assert.deepEqual(authorizations,[undefined,"private-old"]);
  assert.deepEqual(headers,["Bearer private-old","Bearer private-old","Bearer private-new","Bearer private-new"]);
  assert.deepEqual([stats.requests,stats.failedRequests,stats.retries],[6,2,2]);
  assert.deepEqual(data.games,[]);
});

test("four markets use two slots, including their optional lows, and keep the requested order",async()=>{
  const first=Promise.withResolvers(),countries=[];
  let active=0,peak=0;
  const pending=call("steam_prices",{appIds:[1],countries:["cn","US","JP","GB"],includeStoreLows:true},async raw=>{
    if(raw.includes("/lookup/"))return Response.json({"app/1":id});
    const country=new URL(raw).searchParams.get("country");
    peak=Math.max(++active,peak);
    countries.push(country);
    if(country==="CN")await first.promise;
    await Promise.resolve();
    active--;
    return Response.json([]);
  });
  await tick();
  assert(countries.includes("GB"));
  assert.equal(peak,4);
  first.resolve();
  const {stats,data}=await pending;
  assert.deepEqual(data.markets.map(m=>m.country),["CN","US","JP","GB"]);
  assert.equal(stats.requests,9);
  assert.equal(stats.failedRequests,0);
});

test("concurrent MCP calls isolate numeric metrics, preserve error routes and redact details",async()=>{
  const hold=Promise.withResolvers();
  const failed=call("search_games",{query:"private-title"},async url=>{
    if(url.includes("steam"))throw Error("private-url");
    await hold.promise;
    return new Response("private-body",{status:429});
  });
  const good=await call("giveaways",{},()=>Response.json([]));
  hold.resolve();
  const bad=await failed;
  assert.equal(bad.result._meta["gameshelf/route"],"/games/search/v1");
  assert.deepEqual([bad.stats.requests,bad.stats.failedRequests],[2,2]);
  assert.deepEqual([good.stats.requests,good.stats.failedRequests],[1,0]);
  assert(!JSON.stringify(bad.result).includes("private"));
  assert(!JSON.stringify(good.data).includes("elapsedMs"));
  const invalid=await call("giveaways",{limit:0},assert.fail);
  assert(invalid.result.isError);
  assert.equal(invalid.stats.requests,0);
});

test("metadata hits avoid only the detail request and time is measured per call",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2030,0,1)});
  const config={...env,dealCache:dealCache()};
  const send=url=>{
    if(!url.includes("/info/"))return Response.json([]);
    t.mock.timers.tick(23);
    return Response.json({title:"Fixture",id});
  };
  const details=()=>call("game_details",{gameId:id},send,config);
  const first=await details(),second=await details();
  assert.deepEqual([first.stats.elapsedMs,first.stats.requests,first.stats.infoMisses],[23,4,1]);
  assert.deepEqual([second.stats.elapsedMs,second.stats.requests,second.stats.infoHits],[0,3,1]);
  assert.deepEqual(first.data,second.data);
});

test("read errors, failed writes and oversize cache entries are counted separately",async()=>{
  const broken=()=>{throw Error("private-db-error");};
  const config={...env,dealCache:dealCache({get:broken,put:broken})};
  const details=title=>call("game_details",{gameId:id},url=>Response.json(url.includes("/info/")?{id,title}:[]),config);
  const normal=await details("Good");
  assert.equal(normal.data.title,"Good");
  assert.deepEqual([normal.stats.cacheReadErrors,normal.stats.cacheWriteErrors,normal.stats.cacheOversize],[1,1,0]);
  const large=await details("x".repeat(1_250_001));
  assert(large.data);
  assert.deepEqual([large.stats.cacheReadErrors,large.stats.cacheWriteErrors,large.stats.cacheOversize],[1,0,1]);
});
