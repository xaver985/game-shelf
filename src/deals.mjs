import {history} from "./history.mjs";
import {matchesOffer,subscriptions,storeLows,withinWindow} from "./promotions.mjs";
import {money,signalRank,uuid,validCut,check} from "./values.mjs";
import {batches,together} from "./requests.mjs";
import {lookup} from "./itad.mjs";

const comparable=(m,c)=>money(m)&&m.currency===c?m.amount:null;

// Count missing prices before applying discount, currency and budget filters.
export function currentDeals(row,now=Date.now()){
  if(!Array.isArray(row?.deals))return [];
  return row.deals.filter(d=>money(d?.price)&&validCut(d.cut)&&withinWindow(d.expiry,undefined,now));
}
function lowSignal(amount,low){
  return low===null?"unknown":amount<=low?"at_low":amount*100<=low*110+1e-8?"near_low":"above_low";
}
const end=d=>d.expiry?Date.parse(d.expiry):Infinity;
const drmNames=d=>Array.isArray(d.drm)?d.drm.map(x=>x?.name):undefined;
const tieKey=d=>JSON.stringify([d.url,d.shop?.name,d.voucher,drmNames(d),comparable(d.storeLow,d.price.currency),d.expiry]);
function compareDeals(a,b){
  return a.price.amount-b.price.amount||b.cut-a.cut||end(a)-end(b)||
    (a.shop?.id??Infinity)-(b.shop?.id??Infinity)||tieKey(a).localeCompare(tieKey(b),"en");
}
function offers(row,deals,filters,now=Date.now()){
  const best=new Map();
  for(const d of deals){
    const {amount,currency}=d.price;
    if(filters.currency&&currency!==filters.currency||amount>filters.maxPrice||d.cut<filters.minCut||
      !matchesOffer(d,filters,now))continue;
    const previous=best.get(currency);
    if(!previous||compareDeals(d,previous)<0)best.set(currency,d);
  }
  const results=[];
  for(const [currency,d] of best){
    const {amount}=d.price,low=comparable(row.historyLow?.all,currency);
    const signal=lowSignal(amount,low),storeLow=comparable(d.storeLow,currency);
    if(filters.lowOnly&&signal!=="at_low")continue;
    results.push({amount,currency,cut:d.cut,shop:d.shop?.name,low,signal,
      storeLow,storeSignal:lowSignal(amount,storeLow),expiry:d.expiry??null,voucher:d.voucher??null,
      drm:drmNames(d),url:d.url});
  }
  return results.sort((a,b)=>signalRank(a)-signalRank(b)||b.cut-a.cut||a.currency.localeCompare(b.currency));
}

export async function rankedPrices(ids,a,prices,cache,stats,group){
  const {country,minCut,currency,maxPrice,lowOnly,includeOwned,offset}=a;
  // An offer can enter a relative time window even when no prices change.
  if(a.expiresWithinHours!==undefined)cache=null;
  const query=JSON.stringify([2,country,minCut,currency,maxPrice,!!lowOnly,!!includeOwned,a.shops,a.drm,ids]);
  // A new first page always refreshes prices. Only reuse an identical query
  // after checking both accounts and recomputing the set of eligible IDs.
  if(offset>0&&cache){
    const snapshot=await cache.read("prices",stats);
    if(snapshot?.value.query===query){
      if(stats)stats.priceHits++;
      return snapshot.value;
    }
    if(stats)stats.priceMisses++;
  }
  const results=[];
  let missingPrices=0,deadline=Infinity;
  const now=Date.now();
  await batches(ids,200,async batch=>{
    const table=await prices(batch,country);
    for(const id of batch){
      const row=table.get(id), active=currentDeals(row,now);
      if(!active.length){missingPrices++;continue;}
      const best=offers(row,active,a,now);
      if(!best.length)continue;
      for(const d of best)deadline=Math.min(deadline,end(d));
      results.push({id,offers:best});
    }
  },group);
  const rank=g=>signalRank(g.offers[0]);
  results.sort((a,b)=>rank(a)-rank(b)||b.offers[0].cut-a.offers[0].cut||a.id.localeCompare(b.id));
  const snapshot={query,results,missingPrices,deadline:Number.isFinite(deadline)?deadline:null};
  await cache?.write("prices",snapshot,Math.min(deadline,now+60000),stats);
  return snapshot;
}

export async function gameResearch(name,a,{api,prices,source,info,flush}){
  const {country}=a;
  check(a.days===undefined||(Number.isInteger(a.days)&&a.days>=1&&a.days<=730));
  check(a.shopId===undefined||(Number.isSafeInteger(a.shopId)&&a.shopId>0));
  check((a.appId===undefined)!==(a.gameId===undefined));
  check(a.appId===undefined?uuid(a.gameId):Number.isSafeInteger(a.appId)&&a.appId>0);
  const invalid=new Set();
  const id=a.gameId?.toLowerCase()??(await lookup([a.appId],api,{invalid})).get(a.appId);
  if(!id)return {source,appId:a.appId,status:"unmapped",...(invalid.size?{mappingInvalid:true}:{})};
  if(name==="price_history")return {source,appId:a.appId,...await history(id,a,api)};
  const [g,table,subs,lows]=await together([
    ()=>info(id),()=>prices([id],country),()=>subscriptions(api,country,id),()=>storeLows(api,country,[id],a.shops)
  ],api.group);
  await flush?.();
  const p=table.get(id),now=Date.now();
  return {source,country,id,appId:a.appId,...g,tags:g.tags.slice(0,12),reviews:g.reviews.slice(0,10),
    historyLow:p?.historyLow??null,offers:offers(p,currentDeals(p,now),{...a,minCut:0},now),
    subscriptions:subs?.records.filter(s=>withinWindow(s.leaving,undefined,now))??null,
    ...(subs?.incomplete?{subscriptionsIncomplete:true}:{}),...lows(id)};
}
