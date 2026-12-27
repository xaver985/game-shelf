import {itadClient,priceRoute} from "./itad.mjs";
import {ExchangeError} from "./oauth.mjs";
import {discard,measureRequests} from "./requests.mjs";
import {collectPriceBatches} from "./snapshot-prices.mjs";
import {completeLinks,inspectResponse,listRoutes,readLists,resolveWishes,verifyOwnership} from "./snapshot-sources.mjs";
import {check,ProviderError,retryAfter,uuid} from "./values.mjs";

const mappingRoute="/lookup/id/shop/61/v1";
const steamLists={wishlist:"/IWishlistService/GetWishlist/v1/",library:"/IPlayerService/GetOwnedGames/v1/"};
const steamRoutes=Object.values(steamLists);
const sourceByRoute=new Map(Object.entries({...steamLists,...listRoutes}).map(([name,route])=>[route,name]));
const routes=new Set([...sourceByRoute.keys(),mappingRoute,priceRoute]);
const iso=ms=>new Date(ms).toISOString();

// Admission is already closed. Accept only a complete, small JSON control
// message, never rows from an incomplete response. Bound empty and stalled
// streams as well as the decoded body, and never wait for cancellation.
async function partialRestart(response,route){
  const limit=32768;
  if(Number(response.headers?.get?.("Content-Length"))>limit){
    discard(response);
    return false;
  }
  let reader,timer;
  try{
    reader=response.body?.getReader();
    if(!reader)return false;
    const timeout=new Promise(resolve=>{timer=setTimeout(resolve,1000);});
    const bytes=new Uint8Array(limit);
    let length=0;
    for(let reads=0;reads<128;reads++){
      const part=await Promise.race([reader.read(),timeout]);
      if(!part)break;
      if(part.done){
        const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,length));
        const data=JSON.parse(text);
        return data?.restartRequired===true||steamRoutes.includes(route)&&data?.response?.restartRequired===true;
      }
      if(length+part.value.byteLength>limit)break;
      bytes.set(part.value,length);
      length+=part.value.byteLength;
    }
  }catch{
    // An unreadable fragment proves neither a restart nor a complete page.
  }finally{
    clearTimeout(timer);
    void reader?.cancel().catch(()=>{});
  }
  return false;
}

function waitSeconds(error){
  const seconds=error?.retryAfterSeconds;
  if(error?.status===429&&Number.isInteger(seconds)&&seconds>=0&&seconds<=86400)return seconds;
}

function failure(error,stage){
  const info={stage,code:"invalid_response"};
  if(error instanceof ExchangeError)info.route="/oauth/token/";
  else if(error instanceof ProviderError&&routes.has(error.route))info.route=error.route;
  else return info;
  if(["connection","timeout","invalid_json"].includes(error.kind))info.code=error.kind;
  if(Number.isInteger(error.status)&&error.status>=100&&error.status<600){
    info.status=error.status;
    info.code="http";
    const seconds=waitSeconds(error);
    if(seconds!==undefined)info.retryAfterSeconds=seconds;
  }
  return info;
}

// Only positive account-specific confirmations supplied by the caller.
// Regional service catalogs and "redeemed" flags cannot establish a subscription.
function confirmedSubscriptions(input,account){
  if(input===undefined)return new Set();
  check(input?.account===account&&Array.isArray(input.gameIds)&&input.gameIds.every(uuid),
    "Invalid subscription evidence");
  return new Set(input.gameIds.map(id=>id.toLowerCase()));
}

/**
 * Collect one in-memory attempt. request is required (no ambient fetch).
 * account() synchronously returns an opaque revision, changed on every
 * account switch. A supplied mapping cache must belong to that revision.
 * clock() supplies epoch milliseconds. The later report time belongs to
 * compareSnapshots. status describes execution; its attempt.complete also
 * checks coverage, Beijing day boundaries, ownership and price consistency.
 */
export async function collectSnapshot(env,options){
  return (await collectWithLibrary(env,options)).run;
}

// Keep the strict v1 snapshot and the private acquisition trace separate.
export async function collectWithLibrary(env,{request,clock,account,cache,subscriptions}){
  let library;
  check([request,clock,account].every(fn=>typeof fn==="function"));
  let revision;
  try{revision=account();}catch{throw Error("Missing snapshot account");}
  check(typeof revision==="string"&&revision.trim(),"Missing snapshot account");
  const scope={account:revision,source:"itad",market:"CN",currency:"CNY",group:"paid",version:1};
  const confirmed=confirmedSubscriptions(subscriptions,revision);
  const diagnostics={sources:{}},startedAt=iso(clock());
  const run={scope,startedAt,diagnostics,status:"failed",list:{complete:false},ownership:{complete:false}};
  // AbortSignal.reason retains the first failure. A sibling that was already
  // running can still invalidate the whole attempt or extend the backoff.
  let restartRequired=false;
  function onError(error){
    if(!(error instanceof ProviderError||error instanceof ExchangeError))return;
    // A sibling's 401 can rethrow the shared abort reason before the
    // partial body finishes. The original route identifies the source.
    if(api.group.signal.reason===error&&sourceByRoute.has(error.route))
      diagnostics.failedSource=sourceByRoute.get(error.route);
    restartRequired ||= error.restartRequired===true;
    const seconds=waitSeconds(error);
    if(seconds!==undefined)diagnostics.maxRetryAfterSeconds=Math.max(diagnostics.maxRetryAfterSeconds??0,seconds);
  }
  const call=measureRequests(request);
  const {STEAM_ID64,STEAM_API_KEY,ITAD_API_KEY,ITAD_ACCESS_TOKEN,getAccess}=env;
  const config={STEAM_ID64,STEAM_API_KEY,ITAD_API_KEY,ITAD_ACCESS_TOKEN};
  let changed=false;
  function guard(){
    try{changed ||= account()!==revision;}catch{changed=true;}
    if(changed){
      const error=Error("Snapshot account changed");
      api.group.abort(error);
      throw error;
    }
  }
  if(getAccess)config.getAccess=(...args)=>{
    guard();
    return getAccess.apply(env,args);
  };
  async function send(url,options){
    guard();
    api.group.signal.throwIfAborted();
    check(call.stats.requests<43,"Request budget exceeded");
    const route=new URL(url).pathname;
    const response=await call.request(url,options);
    try{
      guard();
      if(!response.ok){
        if(!steamRoutes.includes(route))return response;
        const error=new ProviderError("Steam unavailable",route,response.status);
        if(response.status===429)error.retryAfterSeconds=retryAfter(response,clock());
        throw error;
      }
      // No provider here specifies a cursor. HTTP 202 only acknowledges
      // acceptance, and 206 cannot certify a complete list.
      if(response.status!==202&&response.status!==206&&
        completeLinks(response.headers?.get?.("Link"))&&response.headers?.get?.("Content-Range")==null)
        return response;
    }catch(error){
      discard(response);
      api.group.abort(error);
      onError(error);
      throw error;
    }
    const error=new ProviderError("Partial response",route);
    api.group.abort(error);
    onError(error);
    if(await partialRestart(response,route))restartRequired=true;
    throw error;
  }
  const api=itadClient(config,send,call.stats,{clock,inspect:inspectResponse,onError});
  const scopedCache=cache&&{
    async read(slot,stats){
      let entry;
      try{entry=await cache.read(slot,stats,clock);}catch{stats.cacheReadErrors++;}
      guard();
      if(!(entry?.expires>clock()))return null;
      if(!Array.isArray(entry.value)||entry.value.some(pair=>!Array.isArray(pair)||pair.length!==2)||
        new Set(entry.value.map(([app])=>app)).size!==entry.value.length){
        stats.cacheReadErrors++;
        return null;
      }
      return entry;
    },
    async write(slot,value,expires,stats){
      guard();
      try{await cache.write(slot,value,expires,stats);}catch{stats.cacheWriteErrors++;}
    }
  };
  let stage="lists";
  try{
    const lists=await readLists(config,send,api,{diagnostics,clock,onError});
    guard();
    stage="mapping";
    const wishes=await resolveWishes(lists,api,{cache:scopedCache,clock,stats:call.stats},run);
    guard();
    diagnostics.mapping.observedAt=iso(clock());
    run.ownership=verifyOwnership(lists,wishes,confirmed);
    library=wishes.library;
    stage="prices";
    check(wishes.games.length<=2000,"Wishlist too large");
    run.prices=await collectPriceBatches(wishes.games,api,{now:clock(),clock});
    if(run.prices.error)diagnostics.error={stage,...run.prices.error};
    else run.status="complete";
  }catch(error){
    api.group.abort(error);
    const first=api.group.signal.reason;
    diagnostics.error=failure(first,stage);
  }
  run.finishedAt=iso(clock());
  diagnostics.performance=call.snapshot();
  guard();
  if(restartRequired){
    // Preserve the transport trace, never counts derived from discarded pages.
    const {sources,mapping,overlap,...failureDiagnostics}=diagnostics;
    return {run:{scope,startedAt,finishedAt:run.finishedAt,status:"failed",restartRequired:true,
      list:{complete:false},ownership:{complete:false},diagnostics:failureDiagnostics}};
  }
  return {run,library};
}
