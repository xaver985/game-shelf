// Only the account configured by the operator can be queried.
const positive = n => Number.isSafeInteger(n) && n > 0;
const minutes = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
export async function steam(kind,env,send,{idsOnly=false,inspect}={}) {
  const steamid=env.STEAM_ID64;
  if(typeof steamid!=="string" || !/^7656119\d{10}$/.test(steamid)) throw Error("Set STEAM_ID64");
  const library=kind==="library";
  if(library&&!env.STEAM_API_KEY) throw Error("Set STEAM_API_KEY");
  const path=library?"IPlayerService/GetOwnedGames/v1/":"IWishlistService/GetWishlist/v1/";
  const url=new URL("https://api.steampowered.com/"+path);
  url.searchParams.set("steamid",steamid);
  if(library){
    url.searchParams.set("key",env.STEAM_API_KEY);
    url.searchParams.set("include_appinfo",idsOnly?"0":"1");
    url.searchParams.set("include_played_free_games","0");
  }
  try{
    const response=await send(url.href,{method:"GET",redirect:"manual",signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error();
    const payload=await response.json();
    const data=payload.response;
    inspect?.(payload,response);
    const rows=library?(data.games??(data.game_count===0?[]:null)):data.items;
    if(!Array.isArray(rows)||rows.some(g=>!positive(g?.appid)))throw Error();
    if(library&&data.game_count!==undefined&&data.game_count!==rows.length)throw Error();
    const unique=new Map();
    for(const g of rows){
      unique.set(g.appid, idsOnly?{appId:g.appid}:library?
        {appId:g.appid,title:typeof g.name==="string"?g.name:null,minutes:minutes(g.playtime_forever),
          minutes2weeks:minutes(g.playtime_2weeks)}:
        {appId:g.appid,priority:minutes(g.priority)});
    }
    const games=[...unique.values()];
    if(library&&!idsOnly&&games.some(g=>g.minutes2weeks===null)){
      const extra=await recentMinutes(url,send);
      if(extra)for(const g of games){
        const reported=extra.get(g.appId)??0;
        if(g.minutes2weeks===null)g.minutes2weeks=reported;
        else if(g.minutes2weeks!==reported)g.recentConflict=true;
      }
    }
    return games;
  }catch{
    throw Error(library?"Steam library unavailable: check key and privacy":"Steam wishlist unavailable: check visibility or empty response");
  }
}

// GetOwnedGames can omit recent playtime. Fall back to one complete list,
// and only join IDs already present in the configured Steam library.
async function recentMinutes(ownedUrl,send){
  const values=games=>new Map(games.map(g=>[g.appid,minutes(g.playtime_2weeks)]));
  const url=new URL("/IPlayerService/GetRecentlyPlayedGames/v1/",ownedUrl);
  for(const key of ["steamid","key"])url.searchParams.set(key,ownedUrl.searchParams.get(key));
  try{
    const r=await send(url.href,{method:"GET",redirect:"manual",signal:AbortSignal.timeout(5000)});
    if(!r.ok){await r.body?.cancel();return null;}
    const {total_count,games=[]}=(await r.json()).response;
    if(!Array.isArray(games)||total_count!==games.length||
      games.some(g=>!positive(g?.appid)||minutes(g.playtime_2weeks)===null))return null;
    const recent=values(games);
    return recent.size===total_count?recent:null;
  }catch{return null;}
}

const complete=rows=>rows.every(g=>Number.isSafeInteger(g.minutes2weeks)&&!g.recentConflict);
function recentStats(rows){
  const known=complete(rows);
  const recent=known?rows.filter(g=>g.minutes2weeks>0).sort((a,b)=>b.minutes2weeks-a.minutes2weeks||a.appId-b.appId):null;
  return {recentGames:recent?.length??null,recentMinutes:recent?.reduce((sum,g)=>sum+g.minutes2weeks,0)??null,
    mostPlayed2weeks:recent?.slice(0,5)??null};
}

export function steamPage(rows,kind,{offset=0,limit=20,unplayedOnly=false,recentOnly=false}){
  const library=kind==="library";
  const zero=rows.filter(g=>g.minutes===0).length;
  if(recentOnly&&!complete(rows))throw Error("Steam recent playtime unavailable");
  const visible=recentOnly?rows.filter(g=>g.minutes2weeks>0):unplayedOnly?rows.filter(g=>g.minutes===0):rows;
  const rank=g=>recentOnly?-g.minutes2weeks:library?-(g.minutes??-1):(g.priority??Number.MAX_SAFE_INTEGER);
  const sorted=[...visible].sort((a,b)=>rank(a)-rank(b)||a.appId-b.appId);
  return {
    source:"Steam",total:rows.length,matched:sorted.length,offset,
    nextOffset:offset+limit<sorted.length?offset+limit:null,
    ...(library?{...recentStats(rows),zeroMinutes:zero,unknownMinutes:rows.filter(g=>g.minutes===null).length,
      recordedMinutes:rows.reduce((sum,g)=>sum+(g.minutes??0),0)}:{}),
    games:sorted.slice(offset,offset+limit)
  };
}

// Unreported playtime is unknown, even when the game is in the library.
export function libraryStats(rows,{offset=0,limit=20,backlogMinutes=120}){
  const known=rows.filter(g=>g.minutes!==null);
  const zero=known.filter(g=>g.minutes===0).length;
  const ordered=known.slice().sort((a,b)=>a.minutes-b.minutes||a.appId-b.appId);
  const backlog=ordered.filter(g=>g.minutes<backlogMinutes);
  const recordedMinutes=known.reduce((n,g)=>n+g.minutes,0);
  const middle=Math.floor(ordered.length/2);
  const medianMinutes=known.length?(ordered[middle].minutes+ordered[known.length-1-middle].minutes)/2:null;
  return {source:"Steam",total:rows.length,unknownMinutes:rows.length-known.length,zeroMinutes:zero,
    played:known.length-zero,recordedMinutes,medianMinutes,backlogMinutes,...recentStats(rows),
    backlogCount:backlog.length,lightlyPlayed:backlog.length-zero,
    backlogPercentOfKnown:known.length?Math.round(backlog.length*1000/known.length)/10:null,
    mostPlayed:ordered.slice(-5).reverse().filter(g=>g.minutes>0),
    offset,nextOffset:offset+limit<backlog.length?offset+limit:null,
    backlog:backlog.slice(offset,offset+limit)};
}
