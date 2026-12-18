import {test} from "node:test";
import assert from "node:assert/strict";
import {run,rpc} from "../src/core.mjs";
const [idA,idB,idC]=["a","b","c"].map(c=>"00000000-0000-4000-8000-00000000000"+c);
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
    return Response.json([{id:idB}]);
  }
  assert.equal(opts.headers["ITAD-API-Key"],"fake-itad");
  if(u.pathname==="/lookup/id/shop/61/v1")
    return Response.json({"app/10":idA,"app/20":idB,"app/30":idC});
  assert.equal(u.pathname,"/games/prices/v3");
  return Response.json([{id:idA,deals:[{cut:50,price:{amount:10,currency:u.searchParams.get("country")==="CN"?"CNY":"USD"}}]}]);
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

test("unredeemed counts use one private lookup, never notes or false zeroes",async()=>{
  let calls=0,rows=[{game:{id:idB.toUpperCase()},redeemed:false,note:"private"},{game:{id:idB},redeemed:false},
    {game:{id:idA},redeemed:true}];
  const invoke=()=>call("check_ownership",{appIds:[10,20,30,40]},(url,o)=>{
    if(!url.includes("/copies/"))return fake(url,o);
    calls++;
    assert.equal(o.headers.Authorization,"Bearer fake-access");
    return Response.json(rows);
  });
  const result=await invoke();
  assert.deepEqual(result.results.map(g=>g.unredeemedCopies),[0,2,0,null]);
  assert(!JSON.stringify(result).includes("private"));
  assert.equal(calls,1);
  rows=[{game:{id:idC},redeemed:false}];
  assert.equal((await invoke()).results[2].status,"unredeemed_copy");
  rows=[{game:{id:idB},redeemed:"false"}];
  assert.equal((await invoke()).results[1].unredeemedCopies,null);
});

test("two-week activity joins matched titles only, supports recent ranking and distinguishes incomplete data",async()=>{
  let data={total_count:3,games:[{appid:11,playtime_2weeks:35},{appid:10,playtime_2weeks:10},{appid:99,playtime_2weeks:99}]};
  const send=(url,o)=>{
    if(!url.includes("GetRecentlyPlayedGames"))return fake(url,o);
    assert.equal(new URL(url).searchParams.get("key"),env.STEAM_API_KEY);
    return Response.json({response:data});
  };
  const result=await call("steam_library",{recentOnly:true,limit:1},send);
  assert.deepEqual([result.recentMinutes,result.matched,result.games[0].appId,result.nextOffset],[45,2,11,1]);
  const stats=await call("library_stats",{},send);
  assert.deepEqual([stats.recentGames,stats.recentMinutes,stats.mostPlayed2weeks[0].minutes2weeks],[2,45,35]);
  data.total_count=4;
  const partial=await call("steam_library",{},send);
  assert.equal(partial.recentMinutes,null);
  assert.equal(partial.games[0].minutes2weeks,null);
  await assert.rejects(call("steam_library",{recentOnly:true},send),/unavailable/);
  data={total_count:0};
  assert.equal((await call("library_stats",{},send)).recentMinutes,0);
});
test("complete inline recent data needs no additional Steam request",async()=>{
  let calls=0;
  const stats=await call("library_stats",{},()=>{
    calls++;
    return Response.json({response:{games:[{appid:10,playtime_2weeks:45,playtime_forever:220}]}});
  });
  assert.equal(stats.recentMinutes,45);
  assert.equal(calls,1);
});

test("malformed mappings never imply non-ownership or zero copies, including a known Steam purchase",async()=>{
  const send=(url,o)=>url.includes("/lookup/")?Response.json({"app/10":"bad","app/30":123}):fake(url,o);
  const r=await call("check_ownership",{appIds:[10,30,40]},send);
  assert.deepEqual(r.results.map(x=>x.status),["steam_library","unmapped","unmapped"]);
  assert(r.results.every(x=>x.id===null&&x.inCollection===null&&x.unredeemedCopies===null));
  assert.deepEqual(r.results.map(x=>x.mappingInvalid),[true,true,undefined]);
  const prices=await call("steam_prices",{appIds:[30],includeStoreLows:true},send);
  assert.deepEqual(prices.results,[{steam:"app/30",id:null,mappingInvalid:true,prices:null,storeLows:null}]);
  assert.equal((await call("game_details",{appId:30},send)).mappingInvalid,true);
});

test("invalid copies affect only their own IDs and unattributed records preserve positive lower bounds",async()=>{
  const rows=[{game:{id:idC},redeemed:false},{game:{id:idB},redeemed:null}];
  const invoke=async()=>(await call("check_ownership",{appIds:[10,20,30]},
    (url,o)=>url.includes("/copies/")?Response.json(rows):fake(url,o))).results;
  const valid=await invoke();
  assert.deepEqual(valid.map(g=>g.unredeemedCopies),[0,null,1]);
  assert.equal(valid[2].copiesIncomplete,undefined);
  rows.push({game:{id:"bad"},redeemed:false});
  const partial=await invoke();
  assert.deepEqual(partial.map(g=>g.unredeemedCopies),[null,null,1]);
  assert(partial.every(g=>g.copiesIncomplete));
  assert.equal(partial[2].status,"unredeemed_copy");
});

test("incomplete Steam activity preserves known minutes and refuses conflicting totals",async()=>{
  let recent=null;
  const send=url=>url.includes("GetOwnedGames")?
    Response.json({response:{games:[{appid:1,playtime_forever:100,playtime_2weeks:40},{appid:2,playtime_forever:10}]}}):
    recent?Response.json({response:recent}):new Response(null,{status:503});
  const library=()=>call("steam_library",{},send);
  const partial=await library();
  assert.deepEqual(partial.games.map(x=>x.minutes2weeks),[40,null]);
  assert.equal(partial.recentMinutes,null);
  recent={total_count:0};
  const conflict=await library();
  assert.equal(conflict.games[0].minutes2weeks,40);
  assert(conflict.games[0].recentConflict);
  assert.deepEqual([conflict.recentMinutes,conflict.recentGames,conflict.mostPlayed2weeks],[null,null,null]);
  await assert.rejects(call("steam_library",{recentOnly:true},send),/unavailable/);
  recent={total_count:2,games:[{appid:1,playtime_2weeks:40},{appid:2,playtime_2weeks:5}]};
  assert.equal((await library()).recentMinutes,45);
});
