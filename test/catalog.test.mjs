import test from "node:test";
import assert from "node:assert/strict";
import {run,rpc,tools} from "../src/core.mjs";
import {summarizeHistory} from "../src/history.mjs";
import {libraryStats} from "../src/steam.mjs";
import {titleTerms} from "../src/title-aliases.mjs";

const id = n=>"abcd0000-0000-4000-8000-"+String(n).padStart(12,"0");
const env={ITAD_API_KEY:"fake-itad",ITAD_ACCESS_TOKEN:"fake-token",STEAM_ID64:"76561190000000000",STEAM_API_KEY:"fake-steam"};
const title="超级 & Game? #1";

function catalog({steamDown=false,privateLibrary=false,noResults=false}={}){
  return async(url,init)=>{
    const {hostname,pathname,searchParams}=new URL(url);
    assert.equal(init.redirect,"manual");
    if(hostname==="store.steampowered.com"){
      assert.equal(pathname,"/api/storesearch/");
      assert.equal(searchParams.get("term"),title);
      assert.equal(searchParams.get("l"),"schinese");
      assert(!url.includes("fake"));
      assert.equal(init.headers,undefined);
      if(steamDown)return new Response(null,{status:503});
      return Response.json({items:noResults?[]:[
        {type:"app",id:21,name:title},{type:"app",id:23,name:"Steam only"},{type:"sub",id:200,name:"Package"}
      ]});
    }
    if(hostname==="api.steampowered.com"){
      assert.equal(searchParams.get("key"),env.STEAM_API_KEY);
      return Response.json({response:privateLibrary?{}:{games:[{appid:22},{appid:200}]}});
    }
    assert.equal(hostname,"api.isthereanydeal.com");
    if(pathname==="/collection/games/v1"){
      assert.equal(init.headers.Authorization,"Bearer fake-token");
      return Response.json([{id:id(3).toUpperCase()}]);
    }
    assert.equal(init.headers["ITAD-API-Key"],"fake-itad");
    assert.equal(init.headers.Authorization,undefined);
    if(pathname==="/games/search/v1"){
      assert.equal(searchParams.get("title"),title);
      return Response.json(noResults?[]:[
        {id:id(1),title:"Other",type:"dlc",secret:"private"},
        {id:id(2),title:"Another title",type:"game"},
        {id:id(3),title,type:"game"},{id:id(4),title:"Unmapped"}
      ]);
    }
    if(pathname==="/lookup/shop/61/id/v1")return Response.json({
      [id(1)]:["sub/200","bundle/200","app/1"],
      [id(2).toUpperCase()]:["app/21","app/22","app/22"],[id(3)]:null
    });
    if(pathname==="/lookup/id/shop/61/v1")return Response.json({"app/21":id(2),"app/23":null});
    if(pathname==="/games/prices/v3")return Response.json([{id:id(2),deals:[
      {cut:0,price:{amount:5,currency:"CNY"},shop:{name:"GOG"}},
      {cut:20,price:{amount:1,currency:"CNY"},shop:{name:"Steam"},expiry:"2000-01-01"}
    ]}]);
    throw Error("Unexpected path");
  };
}

test("search merges localized Steam hits by ID, preserves editions and ignores bundles",async()=>{
  const result=await run("search_games",{query:"  "+title+" ",includeStores:true},{ITAD_API_KEY:"fake-itad"},catalog());
  assert.equal(result.steamSearchAvailable,true);
  assert.deepEqual(result.results.slice(0,2).map(r=>r.id),[id(2),id(3)]);
  assert.deepEqual(result.results[0].appIds,[21,22]);
  assert.deepEqual(result.results[0].sources,["ITAD","Steam"]);
  assert.deepEqual(result.results[0].stores,["GOG"]);
  assert.deepEqual(result.results[2].appIds,[1]);
  assert.equal(result.results.length,5);
  assert(!JSON.stringify(result).includes("private"));
});

test("name lookup distinguishes same-name matches and incomplete ownership data",async()=>{
  const result=await run("check_ownership",{query:title},env,catalog());
  assert.deepEqual(result.results.map(g=>g.status),
    ["steam_library","itad_collection","not_listed","unmapped","unmapped"]);
  assert.equal(result.results[1].inSteam,null);
  assert.equal(result.results.find(g=>g.appIds.includes(23)).inCollection,null);
  await assert.rejects(run("check_ownership",{query:title},env,catalog({privateLibrary:true})),/unavailable/);
  assert.deepEqual((await run("check_ownership",{query:title},env,catalog({noResults:true}))).results,[]);
});

test("regional Steam search failure is explicit and ITAD results remain available",async()=>{
  const out=await run("search_games",{query:title,limit:3},env,catalog({steamDown:true}));
  assert.equal(out.steamSearchAvailable,false);
  assert.equal(out.results.length,3);
  assert.equal(out.results[0].title,title);
});

test("a localized Steam-only hit checks all apps mapped to its ITAD game",async()=>{
  const fake=catalog();
  const out=await run("check_ownership",{query:title},env,(url,init)=>{
    if(url.includes("/games/search/"))return Response.json([]);
    if(url.includes("/lookup/shop/")){
      assert.deepEqual(JSON.parse(init.body),[id(2)]);
      return Response.json({[id(2)]:["app/21","app/22"]});
    }
    return fake(url,init);
  });
  assert.equal(out.results[0].status,"steam_library");
  assert.deepEqual(out.results[0].appIds,[21,22]);
  assert.deepEqual(out.results[0].sources,["Steam"]);
});

test("partial Steam matches share a full ITAD page, even when store availability fails",async()=>{
  const fake=catalog();
  const send=(url,init)=>{
    if(url.includes("/games/prices/"))return new Response(null,{status:503});
    if(url.includes("/api/storesearch/"))return Response.json({items:[{id:23,name:title+" 2",type:"app"}]});
    return fake(url,init);
  };
  const out=await run("search_games",{query:title,limit:2},env,send);
  assert.equal(out.storesAvailable,false);
  assert.deepEqual(out.results.map(g=>g.title),["Other",title+" 2"]);
  assert.equal(out.results[0].stores,null);
  const basic=await run("search_games",{query:title,includeStores:false},env,send);
  assert(!("stores" in basic.results[0]));
});

test("history compares same-store changes, counts UTC days once, resets across gaps and splits currencies",()=>{
  const event=(date,shop,amount,currency="CNY")=>({timestamp:date+"T12:00:00Z",shop:{id:shop},
    deal:amount===null?null:{price:{amount,currency}}});
  const rows=[
    event("2024-10-01",1,50),event("2025-01-01",1,40),event("2025-01-02",2,30),
    event("2025-01-03",1,30),event("2025-01-03",2,20),event("2025-01-04",1,null),
    event("2025-01-05",1,25),event("2025-02-01",2,10),event("2025-02-10",2,1,"USD"),
    event("2025-05-10",2,0),{timestamp:"bad"}
  ].reverse();
  const report=summarizeHistory(rows,60,Date.parse("2025-03-01T00:00:00Z"));
  assert.equal(report.ignored,1);
  const [cn,us]=report.currencies;
  assert.deepEqual([cn.currency,cn.low,cn.high,cn.priceDrops,cn.dropDays,cn.dropDaysPer30,cn.meanDaysBetweenDrops],
    ["CNY",10,40,3,2,1,29]);
  assert.equal(cn.lowTrend,"down");
  assert.deepEqual(cn.monthly.map(m=>m.low),[20,10]);
  assert.equal(us.lowTrend,"unknown");
  assert.equal(us.priceDrops,0);
});

test("price_history uses API key for the documented regional history route and handles empty results",async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2026-01-31T12:34:56.789Z"));
  const result=await run("price_history",{appId:620,country:"jp",days:30,shopId:61},env,(url,init)=>{
    const {pathname,searchParams}=new URL(url);
    assert.equal(init.headers["ITAD-API-Key"],"fake-itad");
    assert.equal(init.headers.Authorization,undefined);
    if(pathname.includes("lookup"))return Response.json({"app/620":id(2)});
    assert.equal(pathname,"/games/history/v2");
    assert.equal(searchParams.get("id"),id(2));
    assert.equal(searchParams.get("country"),"JP");
    assert.equal(searchParams.get("shops"),"61");
    assert.equal(searchParams.get("since"),"2026-01-01T12:34:56Z");
    return Response.json([]);
  });
  assert.deepEqual(result.currencies,[]);
});

test("library statistics separate unknown playtime from backlog and page only the backlog",async()=>{
  const result=await run("library_stats",{backlogMinutes:60,offset:1,limit:1},env,url=>{
    assert.equal(new URL(url).searchParams.get("include_appinfo"),"1");
    return Response.json({response:{games:[0,59,60,121,undefined].map((playtime_forever,i)=>({appid:i+1,playtime_forever}))}});
  });
  assert.deepEqual([result.total,result.played,result.zeroMinutes,result.unknownMinutes,result.backlogCount,result.lightlyPlayed],[5,3,1,1,2,1]);
  assert.equal(result.backlogPercentOfKnown,50);
  assert.equal(result.medianMinutes,59.5);
  assert.equal(result.recordedMinutes,240);
  assert.equal(result.mostPlayed[0].appId,4);
  assert.equal(result.backlog[0].appId,2);
  assert.equal(result.nextOffset,null);
  assert.equal(libraryStats([],{}).medianMinutes,null);
  assert.equal(libraryStats([{minutes:null}],{}).backlogPercentOfKnown,null);
});

test("new tools are discoverable and invalid parameters never reach providers",async()=>{
  const calls=[];
  for(const [name,args] of [
    ["search_games",{query:" "}],["search_games",{query:"test",limit:21}],
    ["check_ownership",{appIds:[620],query:"test"}],["check_ownership",{}],
    ["price_history",{appId:1,gameId:id(1)}],["price_history",{appId:620,days:0}],
    ["price_history",{gameId:id(1),shopId:-1}],["library_stats",{backlogMinutes:0}],
    ["budget_picks",{budget:3}],["budget_picks",{budget:0.11,currency:"JPY"}],
    ["budget_picks",{budget:1,currency:"CNY",maxGames:-1}],
    ["waitlist_deals",{minScore:101}],["wishlist_deals",{yearFrom:2025,yearTo:2024}],
    ["waitlist_deals",{genres:[""]}],["wishlist_deals",{types:["unknown"]}],
    ["wishlist_deals",{excludeDlc:"false"}]
  ]){
    assert(tools.some(t=>t.name===name));
    const r=await rpc({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}},env,url=>calls.push(url));
    assert.equal(r.result.content[0].text,"Invalid arguments",name);
  }
  assert.equal(calls.length,0);
});

test("history sends whole UTC seconds for every window and keeps the requested cutoff",async t=>{
  const now=Date.parse("2026-04-17T12:00:00.725Z");
  t.mock.method(Date,"now",()=>now);
  for(const days of [1,7,30,90,180,730]){
    const start=now-days*86400000;
    const row=(ms,amount)=>({timestamp:new Date(ms).toISOString(),shop:{id:61},deal:{price:{amount,currency:"CNY"}}});
    let calls=0;
    const r=await run("price_history",{gameId:id(1),...(days===90?{}:{days})},env,(url,init)=>{
      calls++;
      const {pathname,searchParams:q}=new URL(url);
      assert.equal(pathname,"/games/history/v2");
      assert.equal(q.has("shops"),false);
      assert.equal(q.get("id"),id(1));
      assert.equal(q.get("country"),"CN");
      assert.equal(init.headers.Authorization,undefined);
      if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(q.get("since")))return new Response(null,{status:400});
      assert.equal(Date.parse(q.get("since")),start-725);
      return Response.json([row(start-1,1),row(start,30),row(now,10),row(now+1,0)]);
    });
    assert.equal(calls,1);
    assert.equal(r.since,new Date(start).toISOString());
    assert.equal(r.days,days);
    const [g]=r.currencies;
    assert.deepEqual([g.observations,g.low,g.high,g.priceDrops],[2,10,30,1]);
  }
});

test("an exclusive since parameter includes a change exactly on the whole-second boundary",async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2026-01-02T00:00:00Z"));
  const r=await run("price_history",{gameId:id(1),days:1},env,url=>{
    assert.equal(new URL(url).searchParams.get("since"),"2025-12-31T23:59:59Z");
    return Response.json([{timestamp:"2026-01-01T01:00:00+01:00",shop:{id:61},deal:{price:{amount:8,currency:"CNY"}}}]);
  });
  assert.equal(r.currencies[0].observations,1);
});

test("history never hides an upstream failure with an empty or shorter window",async()=>{
  for(const status of [400,401,429,500]){
    let requests=0;
    const output=await rpc({jsonrpc:"2.0",method:"tools/call",id:5,params:{
      name:"price_history",arguments:{gameId:id(1),days:180,shopId:61}
    }},env,()=>{requests++; return new Response("private provider message",{status});});
    assert.equal(requests,1);
    assert.equal(output.result.isError,true);
    assert.equal(output.result.content[0].text,"ITAD HTTP "+status);
  }
});

test("Chinese terms normalize title marks and full-width numbers without guessing editions",()=>{
  assert.equal(titleTerms("《星露谷物語》").alias,"Stardew Valley");
  assert.equal(titleTerms("星露谷物语 原声带").alias,"Stardew Valley Soundtrack");
  assert.equal(titleTerms("「傳送門 ２」").alias,"Portal 2");
  assert.equal(titleTerms("空洞骑士：丝之歌").alias,"Hollow Knight: Silksong");
  assert.equal(titleTerms("文明 Ⅵ").alias,"Sid Meier's Civilization VI");
  assert.equal(titleTerms("星露谷物语 未知 DLC").alias,undefined);
  assert.equal(titleTerms("传送门 3").alias,undefined);
  assert.deepEqual(titleTerms("C++ & #1"),{term:"C++ & #1"});
});

function bilingual({local=[],extraError=false}={}){
  const terms=[],stores=[],lookups=[];
  const send=async (url,init)=>{
    const {pathname,searchParams:q,hostname}=new URL(url);
    if(hostname==="store.steampowered.com"){
      assert.equal(init.headers,undefined);
      assert(!url.includes("fake"));
      stores.push([q.get("term"),q.get("cc"),q.get("l")]);
      return Response.json({items:q.get("term")==="Stardew Valley"?[
        {type:"app",name:"Stardew Valley",id:413150},{type:"app",name:"Stardew Valley Soundtrack",id:440820}
      ]:[]});
    }
    if(hostname==="api.steampowered.com")return Response.json({response:{games:[{appid:440820}]}});
    if(pathname==="/collection/games/v1")return Response.json([]);
    assert.equal(init.headers["ITAD-API-Key"],env.ITAD_API_KEY);
    if(pathname==="/games/search/v1"){
      const query=q.get("title");
      terms.push(query);
      if(query!=="Stardew Valley")return Response.json(local);
      if(extraError)return new Response(null,{status:503});
      return Response.json([{id:id(1),title:query,type:"game"},{id:id(2),title:query+" Soundtrack",type:"dlc"}]);
    }
    if(pathname.startsWith("/lookup/"))lookups.push(JSON.parse(init.body));
    if(pathname==="/lookup/id/shop/61/v1")return Response.json({"app/413150":id(1),"app/440820":id(2)});
    if(pathname==="/lookup/shop/61/id/v1")return Response.json({[id(1)]:["app/413150"],[id(2)]:["app/440820"]});
    if(pathname==="/games/prices/v3")return Response.json([]);
    throw Error("Unexpected path");
  };
  return {terms,stores,lookups,send};
}

test("a missing traditional Chinese name uses a single alias and preserves the requested region",async()=>{
  const {terms,stores,lookups,send}=bilingual();
  const r=await run("search_games",{query:"《星露谷物語》",country:"tw",limit:1},env,send);
  assert.deepEqual(terms,["星露谷物語","Stardew Valley"]);
  assert.deepEqual(stores,terms.map(term=>[term,"TW","tchinese"]));
  assert.equal(lookups.length,2);
  assert.equal(r.query,"《星露谷物語》");
  assert.equal(r.alias,"Stardew Valley");
  assert.equal(r.results.length,1);
  assert.deepEqual(r.results[0].appIds,[413150]);
  assert.equal(r.results[0].exactTitle,false);
  assert.equal(r.results[0].aliasMatch,true);
});

test("alias hits rank above partial hits and owning the soundtrack does not imply ownership of the game",async()=>{
  const {send,lookups}=bilingual({local:[{id:id(3),title:"星露谷物语攻略"},{id:id(2),title:"星露谷物语原声带"}]});
  const r=await run("check_ownership",{query:"星露谷物语"},env,send);
  assert.equal(r.results.length,3);
  const [game]=r.results;
  assert.equal(game.id,id(1));
  assert.equal(game.status,"not_listed");
  assert.equal(r.results.find(g=>g.id===id(2)).status,"steam_library");
  assert.equal(lookups.length,2);
  assert.equal(new Set(lookups[1]).size,3);
});

test("a known English title in the initial results avoids redundant alias searches",async()=>{
  const {terms,send}=bilingual({local:[{id:id(1),title:"Stardew Valley"}]});
  const r=await run("search_games",{query:"星露谷物语"},env,send);
  assert.deepEqual(terms,["星露谷物语"]);
  assert.equal(r.results[0].aliasMatch,true);
});

test("a failed alias lookup keeps local matches but cannot turn an error into no results",async()=>{
  const local=[{id:id(1),title:"星露谷物语"}];
  const r=await run("search_games",{query:"星露谷物语"},env,bilingual({local,extraError:true}).send);
  assert.equal(r.aliasUnavailable,true);
  assert.equal(r.results[0].exactTitle,true);
  await assert.rejects(run("check_ownership",{query:"星露谷物语"},env,bilingual({extraError:true}).send),/503/);
});
