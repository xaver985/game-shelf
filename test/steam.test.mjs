import {test} from "node:test";
import assert from "node:assert/strict";
import {run,rpc} from "../src/core.mjs";
const env={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"fake-steam",ITAD_API_KEY:"fake-itad",ITAD_ACCESS_TOKEN:"fake-access"};
const call=(name,args={},send=fake)=>run(name,args,env,send);
function fake(raw,opts){
  const u=new URL(raw);
  if(u.host==="api.steampowered.com"){
    assert.equal(opts.headers,undefined);
    assert.equal(u.searchParams.get("steamid"),env.STEAM_ID64);
    if(u.pathname==="/IWishlistService/GetWishlist/v1/"){
      assert(!u.searchParams.has("key"));
      return Response.json({response:{items:[{appid:20,priority:2},{appid:10,priority:0}]}});
    }
    assert.equal(u.pathname,"/IPlayerService/GetOwnedGames/v1/");
    assert.equal(u.searchParams.get("key"),env.STEAM_API_KEY);
    return Response.json({response:{game_count:3,games:[
      {appid:10,name:"Game",playtime_forever:45},{appid:11,playtime_forever:0},{appid:12}
    ]}});
  }
  assert.equal(u.host,"api.isthereanydeal.com");
  assert(!raw.includes(env.STEAM_API_KEY));
  if(u.pathname==="/collection/games/v1"){
    assert.equal(opts.headers.Authorization,"Bearer fake-access");
    return Response.json([{id:"b"}]);
  }
  assert.equal(opts.headers["ITAD-API-Key"],"fake-itad");
  if(u.pathname==="/lookup/id/shop/61/v1")
    return Response.json({"app/10":"a","app/20":"b","app/30":"c"});
  assert.equal(u.pathname,"/games/prices/v3");
  return Response.json([{id:"a",deals:[{cut:50,price:{amount:10,currency:u.searchParams.get("country")==="CN"?"CNY":"USD"}}]}]);
}
test("library totals refer to all pages",async()=>{
  const r=await call("steam_library",{limit:1});
  assert.deepEqual([r.total,r.recordedMinutes,r.nextOffset,r.games[0].appId],[3,45,1,10]);
});
test("missing playtime is not zero",async()=>{
  const r=await call("steam_library",{unplayedOnly:true});
  assert.deepEqual([r.unknownMinutes,r.zeroMinutes,r.matched,r.games[0].appId],[1,1,1,11]);
});
test("priority zero sorts first; no Steam key needed",async()=>{
  const r=await run("steam_wishlist",{limit:1},{STEAM_ID64:env.STEAM_ID64},fake);
  assert.deepEqual(r.games,[{appId:10,priority:0}]);
});
test("ownership uses IDs and distinguishes unmapped games",async()=>{
  const r=await call("check_ownership",{appIds:[10,20,30,40,11,10]});
  assert.deepEqual(r.results.map(x=>x.status),["steam_library","itad_collection","not_listed","unmapped","steam_library"]);
  assert.equal(r.results[3].inCollection,null);
});
test("empty private response cannot be treated as an empty library",async()=>{
  await assert.rejects(call("steam_library",{},()=>Response.json({response:{}})),/unavailable/);
  assert.equal((await call("steam_library",{},()=>Response.json({response:{game_count:0}}))).total,0);
});
test("failed collection blocks negative ownership claims",async()=>{
  await assert.rejects(call("check_ownership",{appIds:[30]},(url,o)=>url.includes("/collection/")?new Response(null,{status:403}):fake(url,o)),/403/);
});
test("multiple markets keep original currencies",async()=>{
  const r=await call("steam_prices",{appIds:[10],countries:["cn","US","CN"]});
  assert.deepEqual(r.markets.map(m=>m.results[0].prices.deals[0].price.currency),["CNY","USD"]);
});
test("invalid market lists and account overrides never reach network",async()=>{
  let n=0;
  for(const a of [{countries:[]},{countries:null},{countries:["US"],country:"CN"},{countries:["CN&"]},{countries:["CN","US","JP","GB","DE"]}]){
    await assert.rejects(call("steam_prices",{appIds:[10],...a},()=>n++));
  }
  await assert.rejects(call("steam_library",{steamid:"other"},()=>n++));
  assert.equal(n,0);
});
test("MCP does not echo Steam key from fetch exception",async()=>{
  const r=await rpc({jsonrpc:"2.0",method:"tools/call",id:1,params:{name:"steam_library"}},env,url=>{throw Error(url)});
  assert(r.result.isError);
  assert(!JSON.stringify(r).includes(env.STEAM_API_KEY));
});
