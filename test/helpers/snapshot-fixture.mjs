import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {collectSnapshot} from "../../src/snapshot-collect.mjs";

// Caller policy is independent of every object produced by the collector.
const account="synthetic-account";
export const expected={
  scope:{account,source:"itad",market:"CN",currency:"CNY",group:"paid",version:1},
  date:"2036-03-01",reportAt:Date.parse("2036-03-01T09:00:00+08:00")
};
export const at=Date.parse("2036-03-01T08:45:00+08:00");
export const id=n=>"ab000000-0000-4000-8000-"+String(n).padStart(12,"0");
const money=amount=>({currency:"CNY",amount});
export const deal=(shop,amount=25,extra={})=>({shop:{id:shop},price:money(amount),regular:money(50),
  cut:100-2*amount,...extra});
const terms={editionId:1,packageId:9,productId:"标准版",license:"permanent",
  drm:[{id:61,name:"Steam"}],platforms:[{id:2},{name:"Linux"}],
  renewal:{period:"month",price:money(30)},url:"https://store.invalid/item",
  timestamp:"2036-02-28T00:00:00Z",startsAt:"2036-02-28T01:00:00Z",expiry:"2036-03-10T00:00:00Z"};
const defaults=ids=>ids.map(key=>({id:key,deals:key===id(1)?
  [deal(2,35,{...terms,voucher:"春季"}),deal(1,25,terms)]:[deal(1)]})).reverse();

// Replace only transport and time. Per-route overrides can supply raw rows,
// a handler for each POST body, or a failing HTTP response.
export async function sample({now=at,finish=now,wishes=[1,2],library=[],waitlist=[{id:id(2)}],
  collection=[],copies=[],subscriptions=[],calls=[],prices=defaults,cache,getAccess,
  mapping=keys=>Object.fromEntries(keys.map(k=>[k,id(Number(k.slice(4)))]))}={}){
  const env={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"synthetic-key",
    ITAD_API_KEY:"synthetic-key",ITAD_ACCESS_TOKEN:"synthetic-token",getAccess};
  const routes={
    "/IWishlistService/GetWishlist/v1/":{response:{items:wishes.map(appid=>({appid}))}},
    "/IPlayerService/GetOwnedGames/v1/":{response:{games:library.map(appid=>({appid}))}},
    "/waitlist/games/v1":waitlist,"/collection/games/v1":collection,"/collection/copies/v1":copies,
    "/lookup/id/shop/61/v1":mapping,"/games/prices/v3":prices
  };
  let time=now;
  async function request(url,init){
    const path=new URL(url).pathname,body=init.body?JSON.parse(init.body):null;
    calls.push([path,body?.length]);
    await tick();
    if(path==="/games/prices/v3")time=finish;
    const handler=routes[path],result=typeof handler==="function"?await handler(body,init):handler;
    return result instanceof Response?result:Response.json(result);
  }
  const run=await collectSnapshot(env,{request,clock:()=>time,account:()=>account,cache,
    subscriptions:{account,gameIds:subscriptions}});
  assert(calls.every(([path])=>Object.hasOwn(routes,path)));
  assert.equal(run.diagnostics.performance.requests,calls.length);
  return run;
}
