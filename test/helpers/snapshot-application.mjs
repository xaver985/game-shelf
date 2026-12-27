// Normal application calls over an isolated database and a synthetic
// provider. The legacy helper uses the original v1 storage interface.
import assert from "node:assert/strict";
import {snapshotDb} from "./snapshot-db.mjs";
import {deal,id} from "./snapshot-fixture.mjs";
import {snapshotApplication,newSnapshotProfile} from "../../src/snapshot-application.mjs";
import {collectSnapshot} from "../../src/snapshot-collect.mjs";
import {publishSnapshot} from "../../src/snapshot-publication.mjs";
import {prepareSnapshot,stageSnapshot} from "../../src/snapshot-store.mjs";
import {retentionWindow} from "../../src/snapshot-retention.mjs";

export const H=3600000,D=24*H,T=Date.parse("2036-03-01T10:00:00+08:00"),R=T+H;
export const label=ms=>retentionWindow(ms).today;
const terms={license:"permanent",productId:"game",packageId:5,editionId:12,platforms:[{id:3}],
  drm:[{id:17}],expiry:new Date(R+24*H).toISOString()};
export const listing=(n,shop=1,extra={})=>deal(shop,n,{...terms,...extra});
export const detailed=[30,35].map(n=>listing(32,1,{renewal:{period:"month",price:{currency:"CNY",amount:n}}}));
export const item=(r,shop=1,game=1)=>r.report.entries.find(e=>e.gameId===id(game)&&e.offer.shopId===shop);
export const facts=e=>[e.price.deltaMinor,e.reminder,e.eligibility.status,e.purchaseBlocked];

export function fixture(t){
  const state={now:T-D,checks:[],calls:[],rows:[],library:[],owned:[],wishes:[1,2],access:"local-a"};
  const clock=()=>state.now,key="LocalV12".repeat(8),db=snapshotDb(t,()=>label(clock()));
  function createProfile(){
    const env={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"fixture",ITAD_API_KEY:"fixture",
      getAccess:async()=>state.access};
    async function request(url,init){
      const path=new URL(url).pathname;
      state.calls.push(path);
      switch(path){
        case "/IWishlistService/GetWishlist/v1/":
          return Response.json({response:{items:state.wishes.map(appid=>({appid}))}});
        case "/IPlayerService/GetOwnedGames/v1/":
          return Response.json({response:{games:state.library.map(appid=>({appid}))}});
        case "/waitlist/games/v1":case "/collection/games/v1":case "/collection/copies/v1":
          return Response.json([]);
        case "/lookup/id/shop/61/v1":
          return Response.json(Object.fromEntries(JSON.parse(init.body).map(k=>[k,id(Number(k.slice(4)))])));
        case "/games/prices/v3":
          if(state.onPrices)await state.onPrices();
          if(state.finish!==undefined)state.now=state.finish;
          if(state.error)return new Response("",{status:state.error});
          return Response.json(state.rows);
        default:throw Error("Unexpected fixture route");
      }
    }
    return newSnapshotProfile({env,request,checks:()=>state.checks,
      subscriptions:scope=>({account:scope.account,gameIds:state.owned})});
  }
  const profile=createProfile();
  const app=conn=>snapshotApplication(conn??db,{key,clock});
  function set(now,offers=[listing(20),listing(37,2)],missing=false){
    state.now=now;
    state.rows=[{id:id(1),deals:offers}];
    if(!missing)state.rows.push({id:id(2),deals:[listing(33)]});
  }
  function confirm(run,{validUntil=R+H,feeMinor=0}={}){
    for(const game of run.prices.games)for(const offer of game.offers)
      state.checks.push({scope:run.scope,observedAt:run.prices.observedAt,finishedAt:run.finishedAt,
        validUntil,gameId:game.gameId,offer,ownership:"not_owned",cost:{tax:"included",taxMinor:0,feeMinor},
        conditions:{region:true,platform:true,activation:true,license:true,renewal:true,promotion:true,prerequisites:true}});
  }
  async function legacy({publish=false}={}){
    const account=()=>profile.revision;
    const run=await collectSnapshot(profile.env,{request:profile.request,account,clock});
    const authority={key,clock,account,scope:run.scope,date:label(clock()),reportAt:clock(),attemptId:crypto.randomUUID()};
    const pack=await prepareSnapshot(run,authority);
    const request={date:authority.date,attemptId:authority.attemptId,envelopeId:pack.envelopeId};
    const saved=await stageSnapshot(db,pack,{...authority,...request});
    assert.equal(saved.status,"ok");
    if(publish)assert.equal((await publishSnapshot(db,{...authority,...request})).status,"published");
    return request;
  }
  async function start(){
    const out=await app().create(profile);
    assert.equal(out.status,"ok");
    return out.session;
  }
  async function prior(session){
    set(T-D,[listing(40),listing(40,2)]);
    const yesterday=await session.collect();
    assert.equal(yesterday.status,"published");
    confirm((await session.read(yesterday)).run);
    return yesterday;
  }
  async function latest(session){
    set(T);
    const last=await session.collect();
    assert(["published","additional"].includes(last.status),JSON.stringify(last));
    confirm((await session.read(last)).run);
    state.now=R;
    return last;
  }
  return {app,profile,createProfile,start,set,confirm,prior,latest,state,db,legacy};
}
