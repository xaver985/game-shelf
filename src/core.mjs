import {gameResearch,currentDeals} from "./deals.mjs";
import {wishlist} from "./wishlist.mjs";
import {ProviderError,uuid,check} from "./values.mjs";
import {searchCatalog,ownershipResults} from "./catalog.mjs";
import {validateFilters,needsInfo,filterOffers} from "./filters.mjs";
import {steam,steamPage,libraryStats} from "./steam.mjs";
import {ExchangeError} from "./oauth.mjs";
import {version} from "./version.mjs";
import {gameInfo} from "./deal-cache.mjs";
import {giveaways,normalizeOffers,matchesOffer,storeLows,withinWindow} from "./promotions.mjs";
import {itadClient,lookup,priceTable} from "./itad.mjs";
import {mapTwo,measureRequests,together} from "./requests.mjs";
import {tools,historyTools} from "./tools.mjs";
import {HistoryError,validHistoryQuery} from "./snapshot-tools.mjs";

// Only the managed host passes a bound reader. Keep discovery and dispatch
// in lockstep. Neither environment strings nor RPC arguments enable it.
const catalog=reader=>typeof reader==="function"?[...tools,...historyTools]:tools;

export {tools};
const source = "IsThereAnyDeal • https://isthereanydeal.com/";
const record = x => x && typeof x==="object" && !Array.isArray(x);
function gameId(x){
  const id = x?.game?.id ?? x?.gameId ?? x?.id;
  check(uuid(id),"Unknown game ID format");
  return id.toLowerCase();
}

export async function run(name,a,env,send=fetch,metrics,reader){
  const call=measureRequests(send);
  try{return await dispatch(name,a,env,call.request,call.stats,reader);}
  finally{if(metrics)Object.assign(metrics,call.snapshot());}
}

async function dispatch(name,a,env,send,stats,reader){
  const def=catalog(reader).find(t=>t.name===name);
  if(historyTools.includes(def)){
    if(!validHistoryQuery(def,a))throw new HistoryError("Invalid history arguments. Use a Beijing date, supported scope and matching page options.");
    return reader(name,a);
  }
  check(def && record(a) && Object.keys(a).every(k=>Object.hasOwn(def.inputSchema.properties,k)));
  const {country="CN",offset=0,limit=20,minCut=1,includeOwned=false,appIds}=a;
  check(typeof country==="string" && /^[a-z]{2}$/i.test(country));
  check(Number.isSafeInteger(offset)&&offset>=0&&Number.isInteger(limit)&&limit>=1&&limit<=50);
  check(Number.isInteger(minCut)&&minCut>=1&&minCut<=100&&typeof includeOwned==="boolean");
  const cc=country.toUpperCase();
  a=normalizeOffers(a);
  check(a.snapshotId===undefined||typeof a.snapshotId==="string"&&/^[a-f0-9]{64}$/.test(a.snapshotId)&&offset>0);
  if(["wishlist_deals","waitlist_deals","budget_picks"].includes(name))validateFilters(a);
  if(name==="library_stats"){
    check(a.backlogMinutes===undefined||(Number.isInteger(a.backlogMinutes)&&a.backlogMinutes>=1&&a.backlogMinutes<=1000000));
    return libraryStats(await steam("library",env,send),a);
  }
  if(name==="steam_library"||name==="steam_wishlist"){
    check(a.unplayedOnly===undefined||typeof a.unplayedOnly==="boolean");
    check(a.recentOnly===undefined||typeof a.recentOnly==="boolean");
    check(!(a.unplayedOnly&&a.recentOnly));
    const kind=name==="steam_library"?"library":"wishlist";
    return steamPage(await steam(kind,env,send),kind,a);
  }
  const api=itadClient(env,send,stats);
  const prices=(ids,market,options)=>priceTable(api,ids,market,options);
  if(name==="giveaways")return giveaways({offset,limit,expiresWithinHours:a.expiresWithinHours},api,source);
  const info=gameInfo(api,env.dealCache,stats);
  const ownership=candidates=>ownershipResults(candidates,{
    api,gameId,library:()=>steam("library",env,send,{idsOnly:true})
  });
  if(name==="search_games"||(name==="check_ownership"&&a.query!==undefined)){
    check(appIds===undefined&&typeof a.query==="string"&&a.query.trim().length>0&&a.query.length<=120);
    check((a.limit??5)<=20&&(a.includeStores===undefined||typeof a.includeStores==="boolean"));
    check(env.ITAD_API_KEY,"Set ITAD_API_KEY");
    const found=await searchCatalog(a.query.trim(),a.limit??5,cc,{api,send});
    if(name==="check_ownership"&&found.results.length){
      found.results=await ownership(found.results);
    } else if(name==="search_games"&&a.includeStores!==false){
      const table=await prices(found.results.map(g=>g.id).filter(Boolean),cc,{optional:true}).catch(()=>null);
      found.storesAvailable=table!==null;
      for(const g of found.results){
        if(!table||!g.id){g.stores=null;continue;}
        const stores=currentDeals(table.get(g.id)).map(d=>d.shop?.name).filter(x=>typeof x==="string");
        g.stores=[...new Set(stores)];
      }
    }
    return {source:["Steam",source],...found};
  }
  if(name==="game_details"||name==="price_history")
    return gameResearch(name,{...a,country:cc},{api,prices,source,info:info.get,flush:info.flush});
  if(name==="wishlist_deals"||name==="budget_picks"){
    return wishlist(name,{...a,country:cc,offset,limit,minCut,includeOwned},{
      api,prices,gameId,source,info:info.get,flush:info.flush,cache:env.dealCache,stats,
      steam:k=>steam(k,env,send,{idsOnly:true})
    });
  }
  if(name==="steam_prices"||name==="check_ownership"){
    check(a.includeStoreLows===undefined||typeof a.includeStoreLows==="boolean");
    if(name==="check_ownership")check(a.limit===undefined&&a.country===undefined);
    check(Array.isArray(appIds)&&appIds.length>0&&appIds.length<=25&&appIds.every(i=>Number.isSafeInteger(i)&&i>0));
    const markets=a.countries??[cc];
    check(a.countries===undefined||(!Object.hasOwn(a,"country")&&Array.isArray(a.countries)));
    check(markets.length>=1&&markets.length<=4&&markets.every(x=>typeof x==="string"&&/^[A-Za-z]{2}$/.test(x)));
    const apps=[...new Set(appIds)],invalid=new Set();
    const mapping=await lookup(apps,api,{invalid});
    const mapped=apps.map(appId=>({appId,id:mapping.get(appId)??null,
      ...(invalid.has(appId)?{mappingInvalid:true}:{})}));
    if(name==="check_ownership")return {source:["Steam",source],results:await ownership(mapped)};
    const ids=[...new Set(mapping.values())];
    const reports=await mapTwo([...new Set(markets.map(x=>x.toUpperCase()))],async country=>{
      const [table,lows]=await together([
        ()=>prices(ids,country),()=>a.includeStoreLows?storeLows(api,country,ids,a.shops):null
      ],api.group);
      return {country,table,lows};
    },api.group);
    const now=Date.now();
    const marketsOut=reports.map(({country,table,lows})=>({source,country,results:mapped.map(({appId,...game})=>{
      const row=table.get(game.id);
      return {steam:"app/"+appId,...game,prices:row?{...row,deals:currentDeals(row,now).filter(d=>matchesOffer(d,a,now))}:null,
        ...lows?.(game.id)};
    })}));
    return a.countries?{markets:marketsOut}:marketsOut[0];
  }
  if(name==="collection_categories"){
    const categories=await api("/collection/groups/v1");
    check(Array.isArray(categories)&&categories.every(g=>Number.isSafeInteger(g?.id)&&typeof g.title==="string"),"Invalid groups");
    return {source,total:categories.length,categories};
  }
  if(name==="collection_copies"){
    const {gameId:id,shopId,redeemed}=a;
    check(id===undefined||uuid(id));
    check(shopId===undefined||(Number.isSafeInteger(shopId)&&shopId>=0));
    check(redeemed===undefined||typeof redeemed==="boolean");
    const rows=await api("/collection/copies/v1");
    check(Array.isArray(rows)&&rows.every(c=>uuid(c?.game?.id)),"Invalid copies");
    const selected=rows.filter(c=>(id===undefined||c.game.id.toLowerCase()===id.toLowerCase())&&
      (shopId===undefined||c.shop?.id===shopId)&&(redeemed===undefined||c.redeemed===redeemed));
    const pageRows=selected.slice(offset,offset+limit);
    const games=pageRows.length?await api("/collection/games/v1"):[];
    check(Array.isArray(games),"Invalid collection");
    const names=new Map(games.map(g=>[gameId(g),g.title??null]));
    const copies=pageRows.map(c=>({id:c.id,gameId:gameId(c),title:names.get(gameId(c))??null,
      shop:c.shop??null,redeemed:c.redeemed??null,price:c.price??null,added:c.added??null}));
    return {source,total:selected.length,offset,nextOffset:offset+limit<selected.length?offset+limit:null,copies};
  }
  check(a.categoryId===undefined||(Number.isSafeInteger(a.categoryId)&&a.categoryId>=0));
  const raw=await api(name==="collection"?"/collection/games/v1":"/waitlist/games/v1");
  check(Array.isArray(raw),"Invalid list");
  const list=a.categoryId===undefined?raw:raw.filter(g=>g.group===a.categoryId);
  const size=needsInfo(a)?Math.min(limit,20):limit;
  const slice=list.slice(offset,offset+size);
  const meta={source,total:list.length,offset,nextOffset:offset+size<list.length?offset+size:null};
  if(name==="collection")return {...meta,games:slice};
  const owned=includeOwned||!slice.length?[]:await api("/collection/games/v1");
  check(Array.isArray(owned),"Invalid collection");
  const ids=new Set(owned.map(gameId));
  const wanted=new Map(slice.filter(x=>!ids.has(gameId(x))).map(x=>[gameId(x),x]));
  const table=await prices([...wanted.keys()],cc);
  const results=[],missing=[];
  for(const [id,g] of wanted){
    const p=table.get(id);
    const active=currentDeals(p);
    if(!active.length){missing.push(id);continue;}
    const deals=active.filter(d=>d.cut>=minCut&&matchesOffer(d,a));
    if(deals.length)results.push({id,title:g.title??g.game?.title,deals,historyLow:p.historyLow});
  }
  const filtered=needsInfo(a)?await filterOffers(results,a,info.get,api.group):{results};
  await info.flush();
  const now=Date.now();
  for(const g of filtered.results)g.deals=g.deals.filter(d=>withinWindow(d.expiry,a.expiresWithinHours,now));
  filtered.results=filtered.results.filter(g=>g.deals.length);
  return {...meta,country:cc,excludedOwned:slice.filter(x=>ids.has(gameId(x))).length,missing,...filtered};
}
// Keep diagnostics separate from the raw exception. Routes are static
// application paths without query strings, credentials or response bodies.
export const providerRoute=error=>error instanceof ProviderError?error.route:undefined;
export async function rpc(q,env,send=fetch,reader){
  const id=q?.id??null;
  const error=(code,message)=>({jsonrpc:"2.0",id,error:{code,message}});
  const ok=result=>({jsonrpc:"2.0",id,result});
  if(!record(q)||q.jsonrpc!=="2.0"||typeof q.method!=="string")return error(-32600,"Invalid Request");
  if(!Object.hasOwn(q,"id"))return null;
  switch(q.method){
    case "initialize":{
      const v=q.params?.protocolVersion;
      return ok({protocolVersion:["2025-03-26","2025-06-18","2025-11-25"].includes(v)?v:"2025-11-25",
        capabilities:{tools:{}},serverInfo:{name:"gameshelf-mcp",version}});
    }
    case "ping": return ok({});
    case "tools/list": return ok({tools:catalog(reader)});
    case "tools/call":{
      const def=catalog(reader).find(t=>t.name===q.params?.name);
      if(!def)return error(-32602,"Unknown tool");
      const archived=historyTools.includes(def);
      const metrics={},_meta={"gameshelf/performance":metrics};
      try{
        const args=archived&&q.params.arguments===null?null:q.params.arguments??{};
        const data=await run(q.params.name,args,env,send,metrics,reader);
        return ok({content:[{type:"text",text:JSON.stringify(data)}],...(archived?{structuredContent:data}:{}),_meta});
      }catch(e){
        if(archived)return ok({isError:true,content:[{type:"text",text:e instanceof HistoryError?
          e.message:"History could not be verified. Restart from the first page."}],_meta});
        const message=/^(Set STEAM_ID64|Set STEAM_API_KEY|Steam recent playtime unavailable|Steam library unavailable: check key and privacy|Steam wishlist unavailable: check visibility or empty response|ITAD login required: run npm run login|ITAD authorization unavailable|ITAD token store busy|Set ITAD_CLIENT_ID and ITAD_CLIENT_SECRET|Invalid arguments|Steam list too large|Wishlist too large|Set ITAD_API_KEY|Authorize ITAD first)$/.test(e.message)||e instanceof ProviderError?e.message:"Provider response unavailable or unexpected";
        const route=providerRoute(e);
        if(route)_meta["gameshelf/route"]=route;
        const content=[{type:"text",text:message}];
        if((e instanceof ProviderError||e instanceof ExchangeError)&&e.status===429){
          const seconds=e.retryAfterSeconds;
          const hint=[];
          if(e instanceof ExchangeError)hint.push("ITAD HTTP 429");
          if(seconds!==undefined){
            _meta["gameshelf/retryAfterSeconds"]=seconds;
            hint.push("Retry-After: "+seconds);
          }
          if(hint.length)content.push({type:"text",text:hint.join("\n")});
        }
        return ok({isError:true,content,_meta});
      }
    }
    default:return error(-32601,"Method not found");
  }
}
