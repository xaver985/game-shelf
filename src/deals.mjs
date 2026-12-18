import {history} from "./history.mjs";
import {filterOffers,needsInfo} from "./filters.mjs";
import {moneyUnits,budgetWindow,pickGames,strategies} from "./budget.mjs";
import {matchesOffer,subscriptions,storeLows,withinWindow} from "./promotions.mjs";

export const uuid=x=>typeof x==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x);
const valid=ok=>{if(!ok)throw Error("Invalid arguments");};
const signals=["at_low","near_low","above_low","unknown"];
const money=m=>Number.isFinite(m?.amount)&&m.amount>=0&&typeof m.currency==="string"&&/^[A-Z]{3}$/.test(m.currency);
const comparable=(m,c)=>money(m)&&m.currency===c?m.amount:null;

// Count missing prices before applying discount, currency and budget filters.
export function currentDeals(row, now=Date.now()){
  if(!Array.isArray(row?.deals))return [];
  return row.deals.filter(d=>money(d?.price) && Number.isInteger(d.cut) && d.cut>=0 && d.cut<=100 &&
    withinWindow(d.expiry,undefined,now));
}

function lowSignal(amount,low){
  return low===null?"unknown":amount<=low?"at_low":amount*100<=low*110+1e-8?"near_low":"above_low";
}
function offers(row,deals,filters={}){
  const best=new Map();
  for(const d of deals){
    const {amount,currency}=d.price;
    if(!matchesOffer(d,filters)||filters.currency&&currency!==filters.currency)continue;
    if(amount>filters.maxPrice||d.cut<filters.minCut)continue;
    const low=comparable(row.historyLow?.all,currency);
    const signal=lowSignal(amount,low),storeLow=comparable(d.storeLow,currency);
    if(filters.lowOnly&&signal!=="at_low")continue;
    const previous=best.get(currency);
    if(previous&&(previous.amount<amount||previous.amount===amount&&previous.cut>=d.cut))continue;
    best.set(currency,{amount,currency,cut:d.cut,shop:d.shop?.name,low,signal,
      storeLow,storeSignal:lowSignal(amount,storeLow),expiry:d.expiry??null,voucher:d.voucher??null,
      drm:Array.isArray(d.drm)?d.drm.map(x=>x?.name):undefined,url:d.url});
  }
  return [...best.values()].sort((a,b)=>signals.indexOf(a.signal)-signals.indexOf(b.signal)||b.cut-a.cut);
}

// At most 4 list reads + 20 lookups + 10 price requests + 6 optional titles.
// Leave headroom for Access, OAuth exchanges and 401 retries on Workers Free.
const lookupSize=500, priceSize=200;
async function batches(items,size,visit){
  for(let i=0;i<items.length;i+=2*size){
    const pair=[visit(items.slice(i,i+size))];
    if(i+size<items.length)pair.push(visit(items.slice(i+size,i+2*size)));
    await Promise.all(pair);
  }
}

async function lookup(apps,api,cache){
  if(apps.length>10000)throw Error("Steam list too large");
  const cached=await cache?.read("mapping");
  const previous=new Map(cached?.value);
  const mapped=new Map(), pending=[];
  for(const n of apps){
    if(previous.has(n))mapped.set(n,previous.get(n));
    else pending.push(n);
  }
  const hits=mapped.size;
  await batches(pending,lookupSize,async batch=>{
    const table=await api("/lookup/id/shop/61/v1",batch.map(n=>"app/"+n));
    if(!table||typeof table!=="object"||Array.isArray(table))throw Error("Invalid lookup");
    for(const n of batch){
      const id=table["app/"+n];
      if(uuid(id))mapped.set(n,id.toLowerCase());
    }
  });
  // Keep only confirmed mappings. Adding an app must not extend stale entries.
  if(cache&&mapped.size>hits)
    await cache.write("mapping",[...mapped],cached?.expires??Date.now()+6*3600_000);
  return mapped;
}

async function rankedPrices(ids,a,prices,cache){
  const {country,minCut,currency,maxPrice,lowOnly,includeOwned,offset}=a;
  // An offer can enter a relative time window even when no prices change.
  if(a.expiresWithinHours!==undefined)cache=null;
  const query=JSON.stringify([country,minCut,currency,maxPrice,!!lowOnly,!!includeOwned,a.shops,a.drm,ids]);
  // A new first page always refreshes prices. Only reuse an identical query
  // after checking both accounts and recomputing the set of eligible IDs.
  if(offset>0&&cache){
    const snapshot=await cache.read("prices");
    if(snapshot?.value.query===query)return snapshot.value;
  }
  const results=[];
  let missingPrices=0, expires=Date.now()+60000;
  await batches(ids,priceSize,async batch=>{
    const table=await prices(batch,country);
    for(const id of batch){
      const row=table.get(id), active=currentDeals(row);
      if(!active.length){missingPrices++;continue;}
      const best=offers(row,active,a);
      if(!best.length)continue;
      for(const d of best)if(d.expiry)expires=Math.min(expires,Date.parse(d.expiry));
      results.push({id,offers:best});
    }
  });
  const rank=g=>signals.indexOf(g.offers[0].signal);
  results.sort((a,b)=>rank(a)-rank(b)||b.offers[0].cut-a.offers[0].cut||a.id.localeCompare(b.id));
  const snapshot={query,results,missingPrices};
  await cache?.write("prices",snapshot,expires);
  return snapshot;
}

export async function research(name,a,{api,prices,steam,gameId,source,cache,info,infoLimit=()=>20}){
  const {country,offset,limit}=a;
  if(name==="game_details"||name==="price_history"){
    valid(a.days===undefined||(Number.isInteger(a.days)&&a.days>=1&&a.days<=730));
    valid(a.shopId===undefined||(Number.isSafeInteger(a.shopId)&&a.shopId>0));
    valid((a.appId===undefined)!==(a.gameId===undefined));
    valid(a.appId===undefined?uuid(a.gameId):Number.isSafeInteger(a.appId)&&a.appId>0);
    const id=a.gameId?.toLowerCase()??(await lookup([a.appId],api)).get(a.appId);
    if(!id)return {source,appId:a.appId,status:"unmapped"};
    if(name==="price_history")return {source,appId:a.appId,...await history(id,a,api)};
    const [g,table,subs,lows]=await Promise.all([
      info(id),prices([id],country),subscriptions(api,country,id),storeLows(api,country,[id],a.shops)
    ]);
    const p=table.get(id);
    return {source,country,id,appId:a.appId,...g,tags:g.tags.slice(0,12),reviews:g.reviews.slice(0,10),
      historyLow:p?.historyLow??null,offers:offers(p,currentDeals(p),{...a,minCut:0}),
      subscriptions:subs,storeLows:lows?.get(id)??null};
  }

  valid(a.currency===undefined||typeof a.currency==="string"&&/^[A-Z]{3}$/.test(a.currency));
  valid(a.maxPrice===undefined||a.currency&&Number.isFinite(a.maxPrice)&&a.maxPrice>=0);
  valid(a.lowOnly===undefined||typeof a.lowOnly==="boolean");
  const planning=name==="budget_picks";
  if(planning){
    valid(a.strategy===undefined||typeof a.strategy==="string"&&Object.hasOwn(strategies,a.strategy));
    valid(a.currency&&moneyUnits(a.currency).units(a.budget)!==null);
    valid(a.maxGames===undefined||(Number.isInteger(a.maxGames)&&a.maxGames>=1&&a.maxGames<=20));
  }
  const [wishes,library]=await Promise.all([steam("wishlist"),steam("library")]);
  const wait=await api("/waitlist/games/v1");
  const collection=await api("/collection/games/v1");
  if(!Array.isArray(wait)||!Array.isArray(collection))throw Error("Invalid list");
  const key=g=>{const id=gameId(g);if(!uuid(id))throw Error("Invalid list");return id.toLowerCase();};
  const mapped=await lookup([...new Set([...wishes,...library].map(g=>g.appId))],api,cache);
  const owned=new Set(collection.map(key)),ownedApps=new Set(library.map(g=>g.appId));
  let unresolvedLibrary=0;
  for(const n of ownedApps){
    if(mapped.has(n))owned.add(mapped.get(n));else unresolvedLibrary++;
  }
  const games=new Map(),missing=[];
  for(const g of wait){
    const id=key(g);
    games.set(id,{id,title:g.title??g.game?.title??null,sources:["ITAD"]});
  }
  for(const {appId} of wishes){
    const id=mapped.get(appId);
    if(!id){missing.push(appId);continue;}
    const g=games.get(id)??{id,title:null,sources:[]};
    if(!g.appId){g.appId=appId;g.sources.push("Steam");}
    games.set(id,g);
  }
  const ids=[...games.keys()].filter(id=>a.includeOwned||!owned.has(id));
  if(ids.length>2000)throw Error("Wishlist too large");
  const {results,missingPrices}=await rankedPrices(ids,a,prices,cache);
  const summary={source:["Steam",source],country,merged:games.size,excludedOwned:games.size-ids.length,
    unresolvedLibrary,unmapped:missing.length,unmappedSample:missing.slice(0,10),missingPrices,offset};
  const advanced=needsInfo(a);
  const size=advanced?Math.min(infoLimit(),planning?20:limit):planning?results.length:limit;
  const plan=planning?budgetWindow(results,a,size):null;
  const window=(plan?.games??results.slice(offset,offset+size)).map(({id,offers})=>({
    ...games.get(id),knownOwned:owned.has(id),offers
  }));
  let page=window;
  if(advanced){
    const filtered=await filterOffers(window,a,info);
    page=filtered.results;
    summary.priceMatches=results.length;
    summary.inspected=window.length;
    summary.unavailable=filtered.unavailable;
  }
  const next=planning?plan.next:offset+size<results.length?offset+size:null;
  if(planning){
    const maxGames=a.maxGames??5;
    const picks=pickGames(page,{...a,maxGames});
    page=picks.games;
    const remainingSlots=maxGames-page.length;
    const more=remainingSlots>0&&plan.more(picks.remaining);
    // Do not echo defaults belonging to other tools into a follow-up request.
    const {limit,includeOwned,...options}=a;
    Object.assign(summary,picks,{nextRequest:more?
      {...options,offset:next,budget:picks.remaining,maxGames:remainingSlots}:null});
  }else{
    summary.nextOffset=next;
    summary.matched=advanced?(offset===0&&next===null?page.length:null):results.length;
  }
  const untitled=page.filter(g=>!g.title).slice(0,planning?infoLimit():Math.min(infoLimit(),6));
  let titleFailed=false;
  await batches(untitled,1,async ([g])=>{
    if(titleFailed)return;
    try{g.title=(await info(g.id)).title??null;}catch{titleFailed=true;}
  });
  return {...summary,games:page};
}
