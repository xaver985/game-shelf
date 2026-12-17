export const uuid=x=>typeof x==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x);
const valid=ok=>{if(!ok)throw Error("Invalid arguments");};
const signals=["at_low","near_low","above_low","unknown"];
const money=m=>Number.isFinite(m?.amount)&&m.amount>=0&&typeof m.currency==="string"&&/^[A-Z]{3}$/.test(m.currency);
const comparable=(m,c)=>money(m)&&m.currency===c?m.amount:null;

// Count missing prices before applying discount, currency and budget filters.
export function currentDeals(row, now=Date.now()){
  if(!Array.isArray(row?.deals))return [];
  return row.deals.filter(d=>money(d?.price) && Number.isInteger(d.cut) && d.cut>=0 && d.cut<=100 &&
    (d.expiry==null || (typeof d.expiry==="string" && Date.parse(d.expiry)>now)));
}

function offers(row,deals,filters={}){
  const best=new Map();
  for(const d of deals){
    const {amount,currency}=d.price;
    if(filters.currency&&currency!==filters.currency)continue;
    if(amount>filters.maxPrice||d.cut<filters.minCut)continue;
    const low=comparable(row.historyLow?.all,currency);
    const signal=low===null?"unknown":amount<=low?"at_low":
      amount*100<=low*110+1e-8?"near_low":"above_low";
    if(filters.lowOnly&&signal!=="at_low")continue;
    const previous=best.get(currency);
    if(previous&&(previous.amount<amount||previous.amount===amount&&previous.cut>=d.cut))continue;
    best.set(currency,{amount,currency,cut:d.cut,shop:d.shop?.name,low,signal,
      storeLow:comparable(d.storeLow,currency),expiry:d.expiry??null,voucher:d.voucher??null,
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
  const query=JSON.stringify([country,minCut,currency,maxPrice,!!lowOnly,!!includeOwned,ids]);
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

export async function research(name,a,{api,prices,steam,gameId,source,cache}){
  const info=id=>api("/games/info/v2?id="+encodeURIComponent(id),undefined,true);
  const {country,offset,limit}=a;
  if(name==="game_details"){
    valid((a.appId===undefined)!==(a.gameId===undefined));
    valid(a.appId===undefined?uuid(a.gameId):Number.isSafeInteger(a.appId)&&a.appId>0);
    const id=a.gameId?.toLowerCase()??(await lookup([a.appId],api)).get(a.appId);
    if(!id)return {source,appId:a.appId,status:"unmapped"};
    const g=await info(id);
    const p=(await prices([id],country)).get(id);
    const names=xs=>xs?.slice(0,8).map(x=>x.name??x);
    return {source,country,id,appId:a.appId,title:g.title,type:g.type,releaseDate:g.releaseDate,
      developers:names(g.developers),publishers:names(g.publishers),tags:g.tags?.slice(0,12),
      reviews:g.reviews?.slice(0,10).map(({source,score,count,url})=>({source,score,count,url}))??[],
      historyLow:p?.historyLow??null,offers:offers(p,currentDeals(p))};
  }

  valid(a.currency===undefined||typeof a.currency==="string"&&/^[A-Z]{3}$/.test(a.currency));
  valid(a.maxPrice===undefined||a.currency&&Number.isFinite(a.maxPrice)&&a.maxPrice>=0);
  valid(a.lowOnly===undefined||typeof a.lowOnly==="boolean");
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
  const page=results.slice(offset,offset+limit).map(({id,offers})=>({
    ...games.get(id),knownOwned:owned.has(id),offers
  }));
  const untitled=page.filter(g=>!g.title).slice(0,6);
  let titleFailed=false;
  await batches(untitled,1,async ([g])=>{
    if(titleFailed)return;
    try{g.title=(await info(g.id)).title??null;}catch{titleFailed=true;}
  });
  return {source:["Steam",source],country,merged:games.size,excludedOwned:games.size-ids.length,
    unresolvedLibrary,unmapped:missing.length,unmappedSample:missing.slice(0,10),missingPrices,
    matched:results.length,offset,nextOffset:offset+limit<results.length?offset+limit:null,games:page};
}
