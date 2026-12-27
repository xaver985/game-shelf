import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {rpc} from "../src/core.mjs";
import {itadClient,lookup} from "../src/itad.mjs";
import {tokenProvider} from "../src/oauth.mjs";
import {mapTwo,measureRequests} from "../src/requests.mjs";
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
  let returned=false;
  const rejected=assert.rejects(pending,/throttled/).then(()=>{returned=true;});
  await tick();
  assert.equal(returned,false);
  other.reject(Error("late failure"));
  await rejected;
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
  t.mock.timers.tick(3600000);
  const expired=await details();
  assert.deepEqual([expired.stats.requests,expired.stats.infoMisses,expired.stats.infoHits],[4,1,0]);
  assert.deepEqual([second.stats.requests,second.stats.infoHits,second.stats.infoMisses],[3,1,0]);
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

const throttled=value=>new Response("private-body",{status:429,headers:value===undefined?{}:{"Retry-After":value}});
const counts=s=>[s.requests,s.failedRequests,s.retries];

const lookupApps=Array.from({length:1001},(_,i)=>i+1);
async function lookupCall(name,slot=-1,bad){
  const config={...env,ITAD_ACCESS_TOKEN:"fixture",dealCache:dealCache()};
  const args=name==="budget_picks"?{currency:"CNY",budget:100}:{currency:"CNY"};
  const sizes=[];
  let sent=0;
  const response=await call(name,args,async(url,{body})=>{
    sent++;
    const path=new URL(url).pathname;
    if(path.includes("GetWishlist"))return Response.json({response:{items:lookupApps.map(appid=>({appid}))}});
    if(path.includes("GetOwnedGames"))return Response.json({response:{games:[]}});
    if(path==="/waitlist/games/v1"||path==="/collection/games/v1")return Response.json([]);
    if(path!=="/lookup/id/shop/61/v1")throw Error("Unexpected request");
    const index=sizes.length;
    sizes.push(JSON.parse(body).length);
    if(index!==slot)return Response.json({});
    return bad instanceof Response?bad:Response.json(bad);
  },config);
  assert.equal(response.stats.requests,sent);
  return {...response,sizes};
}

for(const name of ["wishlist_deals","budget_picks"]){
  for(const slot of [0,1]){
    test(name+" stops lookup dispatch on invalid top-level data in slot "+slot,async()=>{
      for(const bad of [null,[],"private payload",42,false]){
        const {sizes,result,stats}=await lookupCall(name,slot,bad);
        assert.deepEqual(sizes,[500,500]);
        assert.deepEqual(counts(stats),[6,0,0]);
        assert(result.isError);
        assert.deepEqual(result.content,[{type:"text",text:"Provider response unavailable or unexpected"}]);
        assert.equal(result._meta["gameshelf/route"],undefined);
      }
    });
  }
  test(name+" accepts empty lookup tables and runs the final batch",async()=>{
    const {sizes,data,stats}=await lookupCall(name);
    assert.deepEqual(sizes,[500,500,1]);
    assert.deepEqual(counts(stats),[7,0,0]);
    assert.equal(data.unmapped,1001);
  });
}

test("lookup 429 stops new batches without retrying and retains the safe wait hint",async()=>{
  const {sizes,result,stats}=await lookupCall("wishlist_deals",1,throttled("12"));
  assert.deepEqual(sizes,[500,500]);
  assert.deepEqual(counts(stats),[6,1,0]);
  assert.equal(result.content[0].text,"ITAD HTTP 429");
  assert.equal(result._meta["gameshelf/route"],"/lookup/id/shop/61/v1");
  assert.equal(result._meta["gameshelf/retryAfterSeconds"],12);
});

for(const lateStatus of [200,429]){
  test("lookup drains an admitted third batch returning "+lateStatus+" without caching partial results",async()=>{
    const gates=Array.from({length:3},()=>Promise.withResolvers()),sizes=[];
    const cache=dealCache();
    const {request,stats}=measureRequests((url,{body})=>{
      const index=sizes.length;
      sizes.push(JSON.parse(body).length);
      return gates[index].promise;
    });
    const api=itadClient(env,request,stats);
    let settled=false;
    const pending=assert.rejects(lookup(lookupApps,api,{cache,stats}),error=>{
      assert.equal(error,api.group.signal.reason);
      return error.message==="Invalid lookup";
    }).then(()=>{settled=true;});
    await tick();
    assert.deepEqual(sizes,[500,500]);
    gates[0].resolve(Response.json({"app/1":id}));
    await tick();
    assert.deepEqual(sizes,[500,500,1]);
    assert.equal(api.group.signal.aborted,false);
    gates[1].resolve(Response.json(null));
    await tick();
    assert.equal(api.group.signal.reason.message,"Invalid lookup");
    assert.equal(settled,false);
    gates[2].resolve(lateStatus===429?throttled("12"):Response.json({"app/1001":id}));
    await pending;
    assert.deepEqual(counts(stats),[3,lateStatus===429?1:0,0]);
    assert.equal(await cache.read("mapping"),null);
  });
}

test("lookup also closes admission for an injected function without a group",async()=>{
  const sizes=[];
  await assert.rejects(lookup(lookupApps,async(path,keys)=>{
    sizes.push(keys.length);
    return sizes.length===2?null:{};
  }),/Invalid lookup/);
  assert.deepEqual(sizes,[500,500]);
});

test("lookup caches only confirmed mappings and distinguishes bad IDs from absent or null IDs",async()=>{
  const cache=dealCache(),invalid=new Set(),calls=[];
  const {request,stats}=measureRequests(async(url,{body})=>{
    calls.push(JSON.parse(body));
    return Response.json({"app/1":id.toUpperCase(),"app/2":null,"app/3":"invalid"});
  });
  const api=itadClient(env,request,stats);
  const mapped=await lookup([1,2,3,4],api,{cache,invalid,stats});
  assert.deepEqual([...mapped],[[1,id]]);
  assert.deepEqual([...invalid],[3]);
  assert.deepEqual((await cache.read("mapping")).value,[[1,id]]);
  assert.deepEqual(await lookup([1],api,{cache,stats}),mapped);
  assert.deepEqual(calls,[["app/1","app/2","app/3","app/4"]]);
  assert.deepEqual([stats.mappingHits,stats.mappingMisses],[1,4]);
  assert.equal(api.group.signal.aborted,false);
});

for(const first of [401,429]){
  test("wishlist waits for started work without retrying after a 429, first status "+first,{timeout:5000},async()=>{
    const wait=Promise.withResolvers(),collection=Promise.withResolvers(),refresh=Promise.withResolvers();
    const write=Promise.withResolvers(),unlock=Promise.withResolvers();
    const events=[];
    const store={
      read:async()=>({access:"private-old",refresh:"private-original"}),
      async lock(fn){
        events.push("lock");
        try{return await fn();}
        finally{await unlock.promise;events.push("unlock");}
      },
      async write(next){
        await write.promise;
        events.push(next.refresh==="private-next"?"write":"incorrect token");
      }
    };
    const config={...env,ITAD_CLIENT_ID:"fixture",ITAD_CLIENT_SECRET:"private-secret"};
    config.getAccess=tokenProvider(config,store,async()=>{
      events.push("exchange");
      await refresh.promise;
      return Response.json({access_token:"private-new",refresh_token:"private-next"});
    });
    let sent=0;
    const pending=call("wishlist_deals",{},async url=>{
      sent++;
      if(url.includes("GetWishlist"))return Response.json({response:{items:[]}});
      if(url.includes("GetOwnedGames"))return Response.json({response:{game_count:0}});
      return url.includes("/waitlist/")?wait.promise:collection.promise;
    },config).then(reply=>{events.push("return");return reply;});
    await tick();
    assert.equal(sent,4);
    const reply=status=>status===401?wait.resolve(new Response(null,{status})):collection.resolve(throttled("12"));
    reply(first);
    await tick();
    assert.deepEqual(events,first===401?["lock","exchange"]:[]);
    reply(first===401?429:401);
    await tick();
    if(first===401)assert.deepEqual(events,["lock","exchange"]);
    refresh.resolve();
    await tick();
    if(first===401)assert.deepEqual(events,["lock","exchange"]);
    write.resolve();
    await tick();
    if(first===401)assert.deepEqual(events,["lock","exchange","write"]);
    unlock.resolve();
    const {result,stats}=await pending;
    assert.equal(result.content[0].text,"ITAD HTTP 429");
    assert.equal(result._meta["gameshelf/route"],"/collection/games/v1");
    assert.equal(result._meta["gameshelf/retryAfterSeconds"],12);
    assert.deepEqual(counts(stats),[4,2,0]);
    assert.equal(sent,stats.requests);
    assert.deepEqual(events,first===401?["lock","exchange","write","unlock","return"]:["return"]);
    const snapshot=JSON.stringify({result,sent,events});
    assert.doesNotMatch(snapshot,/private|7656119|https:/);
    await tick();
    assert.equal(JSON.stringify({result,sent,events}),snapshot);
  });
}

test("429 hints are bounded seconds in metadata and text, never raw headers, queries or bodies",async t=>{
  const now=Date.UTC(2030,0,1)+250;
  t.mock.method(Date,"now",()=>now);
  const date=ms=>new Date(now+ms).toUTCString();
  for(const [header,expected] of [
    ["0",0],[" 0012 ",12],[date(12000),12],["9".repeat(400),86400],[date(86401000),86400],
    ["Tuesday, 01-Jan-30 00:00:12 GMT",12],["Tue Jan  1 00:00:12 2030",12],
    ["Wednesday, 01-Jan-30 00:00:12 GMT"],["Tue Jan  1 00:00:12 1991"],["Monday, 01-Jan-90 00:00:12 GMT"],
    [undefined],[""],["-1"],["+5"],["1.5"],["1e3"],["10, 20"],["NaN"],["Infinity"],
    ["2030-01-02"],["Sat, 30 Feb 2030 00:00:00 GMT"],[date(-1000)],[date(0)],["private-url"]
  ]){
    const {result,stats}=await call("price_history",{gameId:id},()=>throttled(header));
    assert.equal(result.isError,true);
    assert.deepEqual(counts(stats),[1,1,0]);
    assert.equal(result._meta["gameshelf/route"],"/games/history/v2");
    assert.equal(result._meta["gameshelf/retryAfterSeconds"],expected);
    assert.deepEqual(result.content.map(x=>x.text),expected===undefined?
      ["ITAD HTTP 429"]:["ITAD HTTP 429","Retry-After: "+expected]);
    assert.doesNotMatch(JSON.stringify(result),/private|https:|aa000000|GMT|7656119/);
  }
});

test("a market failure stops both slots before its slow optional sibling finishes",async()=>{
  const slow=Promise.withResolvers(),other=Promise.withResolvers(),seen=[];
  let returned=false;
  const pending=call("steam_prices",{appIds:[1],countries:["CN","US","GB","JP"],includeStoreLows:true},url=>{
    if(url.includes("/lookup/"))return Response.json({"app/1":id});
    const country=new URL(url).searchParams.get("country");
    seen.push(country);
    if(country==="US")return url.includes("/prices/")?throttled("10"):slow.promise;
    return other.promise.then(()=>Response.json([]));
  }).then(reply=>{returned=true;return reply;});
  await tick();
  other.resolve();
  await tick();
  assert.equal(returned,false);
  assert.deepEqual(seen,["CN","CN","US","US"]);
  slow.reject(Error("private-url"));
  const {result,stats}=await pending;
  assert.equal(result.content[0].text,"ITAD HTTP 429");
  assert.equal(result._meta["gameshelf/route"],"/games/prices/v3");
  assert.deepEqual(counts(stats),[5,2,0]);
});

test("optional 429 skips further optional reads but keeps prices and leaves other calls independent",async()=>{
  const seen=[];
  const send=url=>{
    if(url.includes("/lookup/"))return Response.json({"app/1":id});
    if(url.includes("/prices/"))return Response.json([{id,deals:[]}]);
    seen.push(new URL(url).searchParams.get("country"));
    return throttled("90");
  };
  const args={appIds:[1],countries:["CN","US","GB","JP"],includeStoreLows:true};
  const runs=await Promise.all([call("steam_prices",args,send),call("steam_prices",args,send)]);
  for(const {data,stats,result} of runs){
    assert.deepEqual(counts(stats),[7,2,0]);
    assert(data.markets.every(m=>m.results[0].prices.id===id&&m.results[0].storeLows===null));
    assert.equal(result._meta["gameshelf/retryAfterSeconds"],undefined);
  }
  assert.deepEqual(seen.sort(),["CN","CN","US","US"]);
});

test("catalog and details drain delayed failures and retain the first required route",async()=>{
  for(const name of ["search_games","game_details"]){
    const slow=Promise.withResolvers();
    const search=name==="search_games";
    let returned=false;
    const pending=call(name,search?{query:"private-title"}:{gameId:id},url=>{
      if(url.includes("steam")||url.includes("/info/"))return slow.promise;
      if(url.includes("/subs/")||url.includes("/storelow/"))return Response.json([]);
      return new Response("private-body",{status:503,headers:{"Retry-After":"999"}});
    }).then(reply=>{returned=true;return reply;});
    await tick();
    assert.equal(returned,false);
    slow.resolve(throttled("1"));
    const {result,stats}=await pending;
    assert.deepEqual(counts(stats),[search?2:4,2,0]);
    assert.equal(result._meta["gameshelf/route"],search?"/games/search/v1":"/games/prices/v3");
    assert.equal(result._meta["gameshelf/retryAfterSeconds"],undefined);
    assert.deepEqual(result.content,[{type:"text",text:"ITAD HTTP 503"}]);
    assert.doesNotMatch(JSON.stringify(result),/private|https:|aa000000/);
  }
});

test("a 429 on the single 401 retry keeps its route even if discarding the body fails",async()=>{
  let requests=0;
  const config={...env,getAccess:async old=>old?"private-new":"private-old"};
  const {result,stats}=await call("collection",{},()=>{
    if(++requests===1)return new Response(null,{status:401});
    const body=new ReadableStream({cancel:async()=>{throw Error("private cancel");}});
    return new Response(body,{status:429,headers:{"Retry-After":"30"}});
  },config);
  assert.deepEqual(counts(stats),[2,2,1]);
  assert.equal(requests,2);
  assert.equal(result._meta["gameshelf/route"],"/collection/games/v1");
  assert.equal(result._meta["gameshelf/retryAfterSeconds"],30);
  assert.deepEqual(result.content.map(c=>c.text),["ITAD HTTP 429","Retry-After: 30"]);
  await tick();
});

test("ownership does not refresh an optional copies request after a required failure",async()=>{
  const copies=Promise.withResolvers(),lookups=[];
  const config={...env,getAccess:async old=>{lookups.push(old);return "private-old";}};
  const pending=call("check_ownership",{appIds:[1]},url=>{
    if(url.includes("/lookup/"))return Response.json({"app/1":id});
    if(url.includes("GetOwnedGames"))return Response.json({response:{game_count:0}});
    if(url.includes("/copies/"))return copies.promise;
    return throttled("2");
  },config);
  await tick();
  copies.resolve(new Response(null,{status:401}));
  const {result,stats}=await pending;
  assert.deepEqual(lookups,[undefined]);
  assert.equal(result._meta["gameshelf/route"],"/collection/games/v1");
  assert.deepEqual(counts(stats),[4,2,0]);
});

test("a delayed cache miss after throttling is counted without dispatching a detail request",async()=>{
  const lookup=Promise.withResolvers(),paths=[];
  const config={...env,dealCache:dealCache({get:()=>lookup.promise})};
  const pending=call("game_details",{gameId:id},url=>{
    paths.push(new URL(url).pathname);
    return url.includes("/prices/")?throttled("5"):Response.json([]);
  },config);
  await tick();
  lookup.reject(Error("private storage error"));
  const {result,stats}=await pending;
  assert.equal(result._meta["gameshelf/route"],"/games/prices/v3");
  assert.deepEqual([stats.cacheReadErrors,stats.infoMisses,stats.requests],[1,1,3]);
  assert.deepEqual(paths.sort(),["/games/prices/v3","/games/storelow/v2","/games/subs/v1"]);
});

test("a malformed required list closes the free slot before the slow Steam read finishes",async()=>{
  const library=Promise.withResolvers(),seen=[];
  const pending=call("wishlist_deals",{},url=>{
    if(url.includes("GetWishlist"))return Response.json({response:{items:[]}});
    if(url.includes("GetOwnedGames"))return library.promise;
    seen.push(new URL(url).pathname);
    return Response.json({unexpected:"private-body"});
  },{...env,ITAD_ACCESS_TOKEN:"private-token"});
  await tick();
  library.resolve(Response.json({response:{game_count:0}}));
  const {result,stats}=await pending;
  assert.equal(result.isError,true);
  assert.deepEqual(seen,["/waitlist/games/v1"]);
  assert.deepEqual(counts(stats),[3,0,0]); // Invalid shape, but three HTTP successes.
  assert.doesNotMatch(JSON.stringify(result),/private/);
});
