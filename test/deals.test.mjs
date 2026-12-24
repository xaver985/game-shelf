import test from "node:test";
import assert from "node:assert/strict";
import {wishlist} from "../src/wishlist.mjs";
import {run} from "../src/core.mjs";
import {boundedText} from "../src/body.mjs";

const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const deal=(amount,currency="CNY",cut=50)=>({price:{amount,currency},cut,url:"https://example.org/"+amount});
const a={country:"CN",offset:0,limit:10,minCut:1};
const deps={
  steam:k=>(k==="library"?[3]:[1,2,6,7]).map(appId=>({appId})),
  gameId:g=>g.id,
  api:(path,body)=>{
    if(path.startsWith("/lookup"))return Object.fromEntries(body.filter(k=>k!=="app/7").map(k=>[k,id(+k.slice(4))]));
    if(path.startsWith("/collection"))return [{id:id(2)}];
    if(path.startsWith("/waitlist"))return [1,3,4,5].map(n=>({id:id(n),title:"Game "+n}));
    throw Error("no info");
  },
  prices:ids=>new Map(ids.map(key=>[key,{historyLow:{all:{currency:"CNY",amount:10}},deals:[
    {...deal(1),expiry:"2000-01-01T00:00:00Z"},deal(22),deal(key===id(1)?10:11),deal(2,"USD",95)
  ]}]))
};
const get=opts=>wishlist("wishlist_deals",{...a,...opts},deps);
test("dedupe, library-only mapping, collection exclusion, unmapped and stable paging",async()=>{
  const r=await get({limit:1});
  assert.deepEqual([r.merged,r.excludedOwned,r.unmapped,r.matched,r.nextOffset],[6,2,1,4,1]);
  assert.deepEqual(r.games[0].sources,["ITAD","Steam"]);
  assert.equal(r.games[0].offers[0].signal,"at_low");
  assert.equal(r.games[0].offers[1].signal,"unknown");
  assert.equal((await get({offset:1})).games[0].offers[0].signal,"near_low");
  assert.equal((await get({includeOwned:true})).games.filter(g=>g.knownOwned).length,2);
});
test("currency-safe filters and expiry",async()=>{
  assert.equal((await get({currency:"CNY",maxPrice:10})).matched,1);
  assert.equal((await get({lowOnly:true})).matched,1);
  assert.equal((await get({currency:"CNY",minCut:80})).matched,0);
  await assert.rejects(get({maxPrice:30}));
  await assert.rejects(get({lowOnly:1}));
});
test("details use API key for info and never forward private fields",async()=>{
  let calls=0;
  const r=await run("game_details",{appId:1},{ITAD_API_KEY:"fixture"},async(url,o)=>{
    calls++;
    assert.equal(o.headers["ITAD-API-Key"],"fixture");
    assert.equal(o.headers.Authorization,undefined);
    if(url.includes("/lookup/"))return Response.json({"app/1":id(1)});
    if(url.includes("/info/")){
      assert.equal(o.method,"GET");
      return Response.json({title:"Game",reviews:[{source:"Steam",score:91,secret:"omit"}]});
    }
    return Response.json([]);
  });
  assert.equal(calls,5);
  assert.equal(r.reviews[0].score,91);
  assert.equal(r.reviews[0].secret,undefined);
  await assert.rejects(run("game_details",{appId:1,gameId:id(1)},{}));
});
test("stream limits count UTF-8 bytes without content length",async()=>{
  assert.equal(await boundedText(new Response("中文"),5),null);
  assert.equal(await boundedText(new Response("中文"),6),"中文");
});
