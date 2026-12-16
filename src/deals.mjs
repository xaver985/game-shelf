const uuid=x=>typeof x==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x);
const valid=ok=>{if(!ok)throw Error("Invalid arguments");};
const signals=["at_low","near_low","above_low","unknown"];
const money=m=>Number.isFinite(m?.amount)&&m.amount>=0&&/^[A-Z]{3}$/.test(m.currency);
const comparable=(m,c)=>money(m)&&m.currency===c?m.amount:null;

function offers(row,filters={}){
  const best=new Map();
  for(const d of row?.deals??[]){
    if(!money(d.price)||!Number.isFinite(d.cut)||d.cut<0||d.cut>100)continue;
    const {amount,currency}=d.price;
    if(filters.currency&&currency!==filters.currency)continue;
    if(amount>filters.maxPrice||d.cut<filters.minCut)continue;
    if(d.expiry&&Date.parse(d.expiry)<=Date.now())continue;
    const low=comparable(row.historyLow?.all,currency);
    const signal=low===null?"unknown":amount<=low?"at_low":
      amount*100<=low*110+1e-8?"near_low":"above_low";
    if(filters.lowOnly&&signal!=="at_low")continue;
    const previous=best.get(currency);
    if(previous&&(previous.amount<amount||previous.amount===amount&&previous.cut>=d.cut))continue;
    best.set(currency,{amount,currency,cut:d.cut,shop:d.shop?.name,low,signal,
      storeLow:comparable(d.storeLow,currency),expiry:d.expiry??null,voucher:d.voucher??null,
      drm:d.drm?.map(x=>x.name),url:d.url});
  }
  return [...best.values()].sort((a,b)=>signals.indexOf(a.signal)-signals.indexOf(b.signal)||b.cut-a.cut);
}

export async function research(name,a,{api,prices,steam,gameId,source}){
  const info=id=>api("/games/info/v2?id="+encodeURIComponent(id),undefined,true);
  async function lookup(apps){
    const mapped=new Map();
    if(apps.length>10000)throw Error("Steam list too large");
    for(let i=0;i<apps.length;i+=100){
      const batch=apps.slice(i,i+100);
      const table=await api("/lookup/id/shop/61/v1",batch.map(n=>"app/"+n));
      if(!table||typeof table!=="object"||Array.isArray(table))throw Error("Invalid lookup");
      for(const n of batch){
        const id=table["app/"+n];
        if(uuid(id))mapped.set(n,id.toLowerCase());
      }
    }
    return mapped;
  }
  const {country,offset,limit}=a;
  if(name==="game_details"){
    valid((a.appId===undefined)!==(a.gameId===undefined));
    valid(a.appId===undefined?uuid(a.gameId):Number.isSafeInteger(a.appId)&&a.appId>0);
    const id=a.gameId?.toLowerCase()??(await lookup([a.appId])).get(a.appId);
    if(!id)return {source,appId:a.appId,status:"unmapped"};
    const g=await info(id);
    const p=(await prices([id],country)).get(id);
    const names=xs=>xs?.slice(0,8).map(x=>x.name??x);
    return {source,country,id,appId:a.appId,title:g.title,type:g.type,releaseDate:g.releaseDate,
      developers:names(g.developers),publishers:names(g.publishers),tags:g.tags?.slice(0,12),
      reviews:g.reviews?.slice(0,10).map(({source,score,count,url})=>({source,score,count,url}))??[],
      historyLow:p?.historyLow??null,offers:offers(p)};
  }

  valid(a.currency===undefined||typeof a.currency==="string"&&/^[A-Z]{3}$/.test(a.currency));
  valid(a.maxPrice===undefined||a.currency&&Number.isFinite(a.maxPrice)&&a.maxPrice>=0);
  valid(a.lowOnly===undefined||typeof a.lowOnly==="boolean");
  const wishes=await steam("wishlist");
  const library=await steam("library");
  const wait=await api("/waitlist/games/v1");
  const collection=await api("/collection/games/v1");
  if(!Array.isArray(wait)||!Array.isArray(collection))throw Error("Invalid list");
  const key=g=>{const id=gameId(g);if(!uuid(id))throw Error("Invalid list");return id.toLowerCase();};
  const mapped=await lookup([...new Set([...wishes,...library].map(g=>g.appId))]);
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
  const results=[];
  let missingPrices=0;
  for(let i=0;i<ids.length;i+=100){
    const batch=ids.slice(i,i+100),table=await prices(batch,country);
    for(const id of batch){
      if(!table.has(id))missingPrices++;
      const deals=offers(table.get(id),a);
      if(deals.length)results.push({...games.get(id),knownOwned:owned.has(id),offers:deals});
    }
  }
  const rank=g=>signals.indexOf(g.offers[0].signal);
  results.sort((a,b)=>rank(a)-rank(b)||b.offers[0].cut-a.offers[0].cut||a.id.localeCompare(b.id));
  const page=results.slice(offset,offset+limit);
  for(const g of page.filter(x=>!x.title).slice(0,6)){
    try{g.title=(await info(g.id)).title??null;}catch{break;}
  }
  return {source:["Steam",source],country,merged:games.size,excludedOwned:games.size-ids.length,
    unresolvedLibrary,unmapped:missing.length,unmappedSample:missing.slice(0,10),missingPrices,
    matched:results.length,offset,nextOffset:offset+limit<results.length?offset+limit:null,games:page};
}
