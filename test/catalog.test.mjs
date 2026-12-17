import test from "node:test";
import assert from "node:assert/strict";
import {run,rpc,tools} from "../src/core.mjs";
import {summarizeHistory} from "../src/history.mjs";
import {libraryStats} from "../src/steam.mjs";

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

test("price_history uses API key for the documented regional history route and handles empty results",async()=>{
  const result=await run("price_history",{appId:620,country:"jp",days:30,shopId:61},env,(url,init)=>{
    const {pathname,searchParams}=new URL(url);
    assert.equal(init.headers["ITAD-API-Key"],"fake-itad");
    assert.equal(init.headers.Authorization,undefined);
    if(pathname.includes("lookup"))return Response.json({"app/620":id(2)});
    assert.equal(pathname,"/games/history/v2");
    assert.equal(searchParams.get("id"),id(2));
    assert.equal(searchParams.get("country"),"JP");
    assert.equal(searchParams.get("shops"),"61");
    assert(Math.abs(Date.parse(searchParams.get("since"))-Date.now()+30*86400000)<1000);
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
