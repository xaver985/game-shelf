import {rpc,run,tools} from "./src/core.mjs";
import worker from "./src/worker.mjs";
const [idA,idB,idC]=["a","b","c"].map(c=>"00000000-0000-4000-8000-00000000000"+c);
async function tests(){
 let count=0;
 function expect(b,label){if(!b)throw Error(label);count++}
 const env={ITAD_ACCESS_TOKEN:"fake-token",ITAD_API_KEY:"fake-key",MCP_TOKEN:"x".repeat(40)};
 const deal={price:{amount:12.34,currency:"CNY"},cut:65,url:"https://example.org/?aff=keep"};
 const calls=[];
 async function fake(url,opt){
   calls.push([url,opt]);
   const ok=data=>({ok:true,json:async()=>data});
   if(url.endsWith("/waitlist/games/v1"))return ok([{id:idA},{id:idB},{id:idC}]);
   if(url.endsWith("/collection/games/v1"))return ok([{game:{id:idA}}]);
   if(url.endsWith("/lookup/id/shop/61/v1"))return ok({"app/10":idB});
   if(url.includes("/games/prices/v3?country=CN"))return ok(JSON.parse(opt.body).includes(idB)?[{id:idB,deals:[deal]}]:[]);
   throw Error("Unexpected URL");
 }
 const q=(method,params={})=>({jsonrpc:"2.0",id:1,method,params});
 const invoke=(name,args={})=>run(name,args,env,fake);
 const out=await invoke("waitlist_deals",{limit:2});
 expect(out.excludedOwned===1&&out.results.length===1&&out.results[0].id===idB,"ownership");
 expect(out.nextOffset===2&&out.total===3,"paging");
 expect(out.results[0].deals[0].url===deal.url&&out.results[0].deals[0].price.amount===12.34,"source integrity");
 expect(calls[2][1].body===JSON.stringify([idB]),"skip owned before pricing");
 expect(!calls[0][1].headers["ITAD-API-Key"]&&!calls[2][1].headers.Authorization,"credential separation");
 expect((await invoke("waitlist_deals",{offset:2})).missing[0]===idC,"unknown price");
 expect(!(await invoke("waitlist_deals",{minCut:66})).results.length,"threshold");
 expect((await invoke("collection")).games.length===1,"collection");
 const prices=await invoke("steam_prices",{appIds:[10,10,11],country:"cn"});
 expect(prices.results.length===2&&prices.results[1].prices===null,"missing Steam ID");
 expect((await rpc(q("tools/list"),env,fake)).result.tools.length===tools.length,"discover");
 expect((await rpc(q("initialize"),env,fake)).result.serverInfo.name==="gameshelf-mcp","init");
 expect(await rpc({jsonrpc:"2.0",method:"notifications/initialized"},env,fake)===null,"notification");
 for(const args of [{limit:0},{minCut:101},{country:"US&x"},{offset:-1},{token:idA}]){
   const before=calls.length;
   expect((await rpc(q("tools/call",{name:"waitlist_deals",arguments:args}),env,fake)).result.isError&&calls.length===before,"reject bad input");
 }
 const fail=await rpc(q("tools/call",{name:"collection"}),env,async()=>{throw Error(env.ITAD_ACCESS_TOKEN)});
 expect(fail.result.isError&&!JSON.stringify(fail).includes(env.ITAD_ACCESS_TOKEN),"redaction");
 const request=(headers={},body=q("tools/list"))=>worker.fetch(new Request("https://example.org/mcp",{
   method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+env.MCP_TOKEN,...headers},body:JSON.stringify(body)
 }),env);
 expect((await request()).status===200,"authorized");
 expect((await request({Authorization:"bad"})).status===401,"unauthorized");
 expect((await request({Origin:"https://example.org"})).status===403,"origin");
 expect((await request({},{jsonrpc:"2.0",method:"notifications/initialized"})).status===202,"accepted");
 return count;
}
console.log(await tests(),"checks passed");
