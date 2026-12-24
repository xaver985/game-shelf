import {filterOffers,filterSchema,needsInfo} from "./filters.mjs";
import {moneyUnits,budgetWindow,pickGames,strategies} from "./budget.mjs";
import {check} from "./values.mjs";
import {lookup} from "./itad.mjs";
import {rankedPrices} from "./deals.mjs";
import {mapTwo} from "./requests.mjs";

// Prices are already in deterministic signal/discount order. The strategy and
// filters fix how they will be read. Remaining money and slots change per page.
async function fingerprint(name,a,results){
  const filters=[...Object.keys(filterSchema),"country","currency","minCut","maxPrice","shops","drm","expiresWithinHours",
    "lowOnly","includeOwned"].map(key=>a[key]??null);
  const payload=JSON.stringify([name,a.strategy??"count",filters,results]);
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
}

// At most 4 list reads + 20 lookups + 10 price requests before metadata.
// Reserve room for Access, OAuth exchanges and 401 retries on Workers Free.
export async function wishlist(name,a,{api,prices,steam,gameId,source,cache,info,flush,stats}){
  const {country,offset,limit}=a;
  const infoLimit=()=>Math.min(20,43-(stats?.requests??0));
  check(a.currency===undefined||typeof a.currency==="string"&&/^[A-Z]{3}$/.test(a.currency));
  check(a.maxPrice===undefined||a.currency&&Number.isFinite(a.maxPrice)&&a.maxPrice>=0);
  check(a.lowOnly===undefined||typeof a.lowOnly==="boolean");
  const planning=name==="budget_picks";
  if(planning){
    check(a.strategy===undefined||typeof a.strategy==="string"&&Object.hasOwn(strategies,a.strategy));
    check(a.currency&&moneyUnits(a.currency).units(a.budget)!==null);
    check(a.maxGames===undefined||(Number.isInteger(a.maxGames)&&a.maxGames>=1&&a.maxGames<=20));
  }
  const restart=()=>({source:["Steam",source],country,offset,restartRequired:true,games:[],
    ...(planning?{status:"plan_changed",currency:a.currency,budget:a.budget,total:0,remaining:a.budget,nextRequest:null}
      :{status:"results_changed",nextOffset:null})});
  if(planning&&offset>0&&!a.snapshotId)return restart();
  async function privateList(path){
    const rows=await api(path);
    if(!Array.isArray(rows))throw Error("Invalid list");
    return rows;
  }
  const [wishes,library,wait,collection]=await mapTwo([
    ()=>steam("wishlist"),()=>steam("library"),
    ()=>privateList("/waitlist/games/v1"),()=>privateList("/collection/games/v1")
  ],read=>read(),api.group);
  const mapped=await lookup([...new Set([...wishes,...library].map(g=>g.appId))],api,{cache,stats});
  const owned=new Set(collection.map(gameId)),ownedApps=new Set(library.map(g=>g.appId));
  let unresolvedLibrary=0;
  for(const n of ownedApps){
    if(mapped.has(n))owned.add(mapped.get(n));else unresolvedLibrary++;
  }
  const games=new Map(),missing=[];
  for(const g of wait){
    const id=gameId(g);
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
  const {results,missingPrices,deadline}=await rankedPrices(ids.sort(),a,prices,cache,stats,api.group);
  const summary={source:["Steam",source],country,merged:games.size,excludedOwned:games.size-ids.length,
    unresolvedLibrary,unmapped:missing.length,unmappedSample:missing.slice(0,10),missingPrices,offset};
  const advanced=needsInfo(a);
  const size=advanced?Math.min(infoLimit(),planning?20:limit):planning?results.length:limit;
  const plan=planning?budgetWindow(results,a,size):null;
  const next=planning?plan.next:offset+size<results.length?offset+size:null;
  if(a.snapshotId||next!==null){
    summary.snapshotId=await fingerprint(name,a,results);
    if(a.snapshotId&&a.snapshotId!==summary.snapshotId)return restart();
  }
  if(plan)summary.priceMatches=plan.priceMatches;
  const window=(plan?.games??results.slice(offset,offset+size)).map(({id,offers})=>({
    ...games.get(id),knownOwned:owned.has(id),offers
  }));
  let page=window;
  if(advanced){
    const filtered=await filterOffers(window,a,info,api.group);
    page=filtered.results;
    summary.priceMatches??=results.length;
    summary.inspected=window.length;
    summary.unavailable=filtered.unavailable;
  }
  if(planning){
    const maxGames=a.maxGames??5;
    const picks=pickGames(page,{...a,maxGames});
    page=picks.games;
    const remainingSlots=maxGames-page.length;
    const more=remainingSlots>0&&plan.more(picks.remaining);
    // Do not echo defaults belonging to other tools into a follow-up request.
    const {limit,includeOwned,...options}=a;
    Object.assign(summary,picks,{nextRequest:more?
      {...options,snapshotId:summary.snapshotId,offset:next,budget:picks.remaining,maxGames:remainingSlots}:null});
  }else{
    summary.nextOffset=next;
    summary.matched=advanced?(offset===0&&next===null?page.length:null):results.length;
  }
  const untitled=page.filter(g=>!g.title).slice(0,planning?infoLimit():Math.min(infoLimit(),6));
  let titleFailed=false;
  await mapTwo(untitled,async g=>{
    if(titleFailed)return;
    try{g.title=(await info(g.id,{optional:true})).title??null;}catch{titleFailed=true;}
  });
  await flush?.();
  // A title, metadata lookup or cache write may outlive a selected offer.
  if(deadline!==null&&deadline<=Date.now())return restart();
  return {...summary,games:page};
}
