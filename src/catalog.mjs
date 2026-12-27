import {uuid} from "./values.mjs";
import {discard,together} from "./requests.mjs";
import {lookup} from "./itad.mjs";
import {titleTerms} from "./title-aliases.mjs";

// Compare names only for ranking. Cross-store joins and ownership use IDs.
const normalized = s => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g," ");
const appId = n => Number.isSafeInteger(n) && n > 0;
const object = x => x && typeof x === "object" && !Array.isArray(x);
const requireData = ok => { if (!ok) throw Error("Invalid catalog response"); };

async function steamSearch(query,country,send) {
  const language = ["TW","HK","MO"].includes(country)?"tchinese":country==="CN"?"schinese":"english";
  const params = new URLSearchParams({term:query,cc:country,l:language});
  try {
    const response = await send("https://store.steampowered.com/api/storesearch/?"+params,{
      method:"GET",redirect:"manual",signal:AbortSignal.timeout(6000)
    });
    if (!response.ok) {
      discard(response);
      return null;
    }
    const {items} = await response.json();
    if (!Array.isArray(items)) return null;
    return items.filter(x=>appId(x?.id) && typeof x.name==="string" &&
      ["app","game","dlc","demo","music"].includes(x.type)).slice(0,20);
  } catch {
    return null; // The regional Steam store is supplemental to the ITAD catalog.
  }
}

export async function searchCatalog(query,limit,country,{api,send}) {
  const {term,alias}=titleTerms(query);
  const find=async (title,optional=false)=>{
    const params=new URLSearchParams({title,results:String(limit)});
    const [catalog,steam]=await together([
      ()=>api("/games/search/v1?"+params,undefined,true,{optional}),
      ()=>steamSearch(title,country,send)
    ],optional?undefined:api.group);
    requireData(Array.isArray(catalog));
    const games=catalog.slice(0,limit);
    for(const g of games)requireData(uuid(g?.id) && typeof g.title==="string");
    return {games,steam};
  };
  const primary=await find(term);
  const exact=normalized(term), alternate=alias&&normalized(alias);
  const catalog=primary.games, steam=primary.steam??[];
  let steamSearchAvailable=primary.steam!==null;
  // Search at most one extra term, then share the ID and price lookups.
  let aliasUnavailable=false;
  if(alias && !catalog.some(g=>normalized(g.title)===alternate) && !steam.some(g=>normalized(g.name)===alternate)){
    try {
      const extra=await find(alias,!!(catalog.length||steam.length));
      catalog.push(...extra.games);
      steam.push(...(extra.steam??[]));
      steamSearchAvailable ||= extra.steam!==null;
    } catch(error) {
      // Preserve existing matches, but never present a failed lookup as no hits.
      if(!catalog.length&&!steam.length)throw error;
      aliasUnavailable=true;
    }
  }
  const byId = new Map(), rank = new Map();
  for (const [i,g] of catalog.entries()) {
    const id = g.id.toLowerCase();
    if(byId.has(id)) continue;
    const hit={id,title:g.title,type:g.type??null,appIds:[],sources:["ITAD"]};
    byId.set(id,hit);
    rank.set(hit,i);
  }

  // A localized Steam hit may be absent from ITAD's title results. Include
  // its mapped game in the reverse lookup to check every linked Steam app.
  const invalid=new Set();
  const linked=await lookup([...new Set(steam.map(g=>g.id))],api,{invalid});
  for(const [i,item] of steam.entries()){
    const id=linked.get(item.id);
    if(!id)continue;
    if(!byId.has(id)){
      const hit={id,title:item.name,type:item.type==="app"?null:item.type,appIds:[],sources:[]};
      byId.set(id,hit);
      rank.set(hit,i);
    }
  }
  const reverse = byId.size ? await api("/lookup/shop/61/id/v1",[...byId.keys()]) : {};
  requireData(object(reverse));
  // Ignore Steam packages and bundle IDs, which can overlap the app ID range.
  const byApp = new Map();
  for (const [id,products] of Object.entries(reverse)) {
    const candidate = byId.get(id.toLowerCase());
    if (!candidate || products==null) continue;
    requireData(Array.isArray(products));
    for (const product of products) {
      const n = typeof product==="string" && /^app\/[1-9]\d*$/.test(product) ? Number(product.slice(4)) : null;
      if (!appId(n) || candidate.appIds.includes(n) || (linked.has(n)&&linked.get(n)!==candidate.id)) continue;
      candidate.appIds.push(n);
      byApp.set(n,candidate);
    }
  }
  for (const [i,item] of steam.entries()) {
    const id = linked.get(item.id)??null;
    const key = id??("steam/"+item.id);
    const g = byId.get(key) ?? byApp.get(item.id) ??
      {id,title:item.name,type:item.type==="app"?null:item.type,appIds:[],sources:[]};
    if(!g.id&&invalid.has(item.id))g.mappingInvalid=true;
    if (!g.appIds.includes(item.id)) g.appIds.push(item.id);
    if (!g.sources.includes("Steam")) g.sources.push("Steam");
    if (g.title!==item.name && (!g.steamTitle || normalized(item.name)===exact)) g.steamTitle=item.name;
    rank.set(g,Math.min(i,rank.get(g)??i));
    if (!byApp.has(item.id)) byId.set(key,g);
    byApp.set(item.id,g);
  }
  const results = [...byId.values()];
  for(const g of results){
    const titles=[g.title,g.steamTitle].filter(Boolean).map(normalized);
    g.exactTitle=titles.includes(exact);
    if(alias)g.aliasMatch=titles.includes(alternate);
  }
  const priority=g=>g.exactTitle?2:g.aliasMatch?1:0;
  // Interleave by provider position, so a full ITAD page cannot hide localized hits.
  results.sort((a,b)=>priority(b)-priority(a)||rank.get(a)-rank.get(b));
  return {query,country,steamSearchAvailable,...(alias?{alias,aliasUnavailable}:{}),results:results.slice(0,limit)};
}

// One copy lookup for the whole result set. Notes, tags and prices never
// leave this function. Missing data cannot establish a zero count.
async function pendingCopies(api){
  const copies=await api("/collection/copies/v1",undefined,false,{optional:true,timeout:5000}).catch(()=>null);
  if(!Array.isArray(copies))return null;
  return indexCopies(copies);
}

export function indexCopies(copies){
  const counts=new Map(),invalid=new Set();
  let unidentified=false;
  for(const copy of copies){
    if(!uuid(copy?.game?.id)){unidentified=true;continue;}
    const id=copy.game.id.toLowerCase();
    if(typeof copy.redeemed!=="boolean")invalid.add(id);
    else if(!copy.redeemed)counts.set(id,(counts.get(id)??0)+1);
  }
  return id=>{
    const incomplete=unidentified||invalid.has(id);
    return {unredeemedCopies:counts.get(id)??(incomplete?null:0),...(incomplete?{copiesIncomplete:true}:{})};
  };
}
export async function ownershipResults(candidates,{api,library,gameId}) {
  const mapped=candidates.some(g=>g.id);
  async function savedGames(){
    const collection=mapped?await api("/collection/games/v1"):[];
    requireData(Array.isArray(collection));
    return new Set(collection.map(gameId));
  }
  const [rows,saved,pending]=await together([
    library,savedGames,()=>mapped?pendingCopies(api):null
  ],api.group);
  const owned = new Set(rows.map(g=>g.appId));
  return candidates.map(g=>{
    const ids = g.appIds??[g.appId];
    const inSteam = ids.length ? ids.some(n=>owned.has(n)) : null;
    const inCollection = g.id ? saved.has(g.id) : null;
    const copies=g.id&&pending?pending(g.id):{unredeemedCopies:null};
    const status = inSteam ? "steam_library" : inCollection ? "itad_collection" :
      copies.unredeemedCopies>0 ? "unredeemed_copy" : inSteam===null || inCollection===null ? "unmapped" : "not_listed";
    return {...g,inSteam,inCollection,status,...copies};
  });
}
