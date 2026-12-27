import {indexCopies} from "./catalog.mjs";
import {lookup} from "./itad.mjs";
import {mapTwo} from "./requests.mjs";
import {steam} from "./steam.mjs";
import {check,ProviderError,uuid} from "./values.mjs";

const byNumber=(a,b)=>a-b;
export const listRoutes={waitlist:"/waitlist/games/v1",collection:"/collection/games/v1",copies:"/collection/copies/v1"};

// RFC 8288 links may contain commas and semicolons inside the target or a
// quoted parameter. Consume a complete target, then only its own parameters.
// No link is fetched. A malformed boundary cannot certify a whole response.
export function completeLinks(value){
  if(!value)return true;
  const target=/[ \t]*<[^<>]*>[ \t]*/y;
  const parameter=/;[ \t]*([^=;,\s"]+)[ \t]*(?:=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^,;\s"]+))[ \t]*)?/y;
  let i=0;
  while(i<value.length){
    target.lastIndex=i;
    if(!target.test(value))return false;
    i=target.lastIndex;
    let seenRel=false;
    while(value[i]===";"){
      parameter.lastIndex=i;
      const part=parameter.exec(value);
      if(!part)return false;
      i=parameter.lastIndex;
      if(seenRel||part[1].toLowerCase()!=="rel")continue;
      seenRel=true;
      const rel=part[2]?.replace(/\\(.)/g,"$1")??part[3];
      if(!rel?.trim()||rel.toLowerCase().split(/[ \t]+/).includes("next"))return false;
    }
    if(i<value.length&&value[i++]!==",")return false;
  }
  return true;
}

// These endpoints supply complete lists. nextOffset / nextRequest belong
// to the MCP presentation layer. Never interpret a page as a whole list.
export function inspectResponse(data,response,route,size=data?.length){
  if(data?.restartRequired===true){
    const error=new ProviderError("Restart required",route);
    error.restartRequired=true;
    throw error;
  }
  const total=response?.headers?.get?.("X-Total-Count");
  if(total!=null){
    const records=size??Object.keys(data??{}).length;
    if(!/^\d+$/.test(total)||Number(total)!==records)throw new ProviderError("Invalid count",route);
  }
}

function checkList(data,size){
  check(data&&typeof data==="object"&&!Array.isArray(data));
  // A failed envelope can still carry an empty array or game_count=0.
  const {error,errors,failed,success,ok,eresult,status}=data;
  check(!error&&(!errors||Array.isArray(errors)&&!errors.length)&&!failed);
  check([undefined,true,1].includes(success)&&[undefined,true,1].includes(ok)&&
    (eresult===undefined||eresult===1)&&!/^(?:error|fail|failed|failure|[45]\d\d)$/i.test(String(status).trim()));
  // Defensive aliases, not a Steam paging contract. An offset of zero is
  // still a cursor. Only an absent, null or empty token indicates no token.
  check(data.next_offset==null&&(data.next_page_token==null||data.next_page_token==="")&&
    !data.more&&!data.hasMore&&!data.has_more&&!data.truncated&&
    data.complete!==false&&data.nextOffset==null&&data.nextRequest==null&&data.next_cursor==null&&
    data.nextCursor==null&&data.next==null);
  for(const field of ["total","count","total_count","item_count","game_count"])
    if(Object.hasOwn(data,field))check(data[field]===size);
}

function gameIds(rows){
  const ids=new Set();
  for(const row of rows){
    const id=row?.game?.id??row?.gameId??row?.id;
    check(uuid(id));
    const key=id.toLowerCase();
    // A record's own numeric ID is not a game ID.
    if(row.game!=null)check(uuid(row.game.id)&&row.game.id.toLowerCase()===key);
    if(row.gameId!=null)check(uuid(row.gameId)&&row.gameId.toLowerCase()===key);
    if(uuid(row.id))check(row.id.toLowerCase()===key);
    ids.add(key);
  }
  return [...ids].sort();
}

function copiesByGame(rows){
  const identities=new Map(),copies=[],redeemed=new Set(),invalid=new Set();
  for(const row of rows){
    check(uuid(row?.game?.id));
    const id=row.game.id.toLowerCase();
    if(row.gameId!=null)check(uuid(row.gameId)&&row.gameId.toLowerCase()===id);
    // A missing copy ID does not identify two otherwise similar gifts.
    // A supplied ID may only refer to one game and redemption state.
    if(row.id!=null){
      check(Number.isSafeInteger(row.id)&&row.id>0||typeof row.id==="string"&&row.id.trim());
      const key=String(row.id),prior=identities.get(key);
      if(prior){
        check(prior.game.id.toLowerCase()===id&&prior.redeemed===row.redeemed);
        continue;
      }
      identities.set(key,row);
    }
    if(row.redeemed===true)redeemed.add(id);
    if(typeof row.redeemed!=="boolean")invalid.add(id);
    copies.push(row);
  }
  return {pending:indexCopies(copies),redeemed,records:copies.length,invalidGames:invalid.size};
}

export async function readLists(env,send,api,{diagnostics,clock,onError}){
  const sources=diagnostics.sources;
  const lists={};
  async function read(name){
    let rows,records,invalidGames;
    try{
      if(name==="wishlist"||name==="library"){
        const games=await steam(name,env,send,{idsOnly:true,inspect(payload,response){
          const data=payload.response;
          const key=name==="library"?"games":"items";
          rows=data?.[key]?.length??0;
          try{
            inspectResponse(data);
            inspectResponse(payload,response,null,rows);
            checkList(payload,rows);
            checkList(data,rows);
            if(data.steamid!==undefined)check(data.steamid===env.STEAM_ID64);
            if(Object.hasOwn(data,key))check(Array.isArray(data[key]));
          }catch(error){
            // steam() replaces provider details with a public error.
            if(!api.group.signal.aborted)diagnostics.failedSource=name;
            api.group.abort(error);
            onError(error);
            throw error;
          }
        }});
        lists[name]=games.map(g=>g.appId).sort(byNumber);
        records=games.length;
      }else{
        const data=await api(listRoutes[name]);
        check(Array.isArray(data));
        rows=data.length;
        if(name==="copies"){
          lists.copies=copiesByGame(data);
          ({records,invalidGames}=lists.copies);
        }else{
          lists[name]=gameIds(data);
          records=lists[name].length;
        }
      }
      sources[name]={rows,records,observedAt:new Date(clock()).toISOString(),
        ...(invalidGames!==undefined?{invalidGames}:{})};
    }catch(error){
      api.group.abort(error);
      if(!diagnostics.failedSource&&api.group.signal.reason===error)diagnostics.failedSource=name;
      throw error;
    }
  }
  await mapTwo(["wishlist","library",...Object.keys(listRoutes)],read,api.group);
  return lists;
}

function coverage(apps,evidence){
  const counts={requested:apps.length,mapped:0,unmapped:0,missing:0,invalid:0,failed:0,skipped:0};
  for(const app of apps){
    const id=evidence.get(app);
    if(id===undefined)counts.skipped++;
    else if(id===null)counts.unmapped++;
    else if(uuid(id))counts.mapped++;
    else counts[id]++;
  }
  return counts;
}

// The two sets may overlap. Count coverage separately, but request each
// Steam app once. The comparator's mapping contains only wishlist evidence.
function joinWishes({wishlist,waitlist},evidence,run){
  const mapping=new Map(),byGame=new Map(waitlist.map(id=>[id,{waitlist:true,appIds:[]}]));
  for(const app of wishlist){
    const id=evidence.get(app);
    if(id===undefined||id==="missing"||id==="failed")continue;
    mapping.set(app,id);
    if(!uuid(id))continue;
    if(!byGame.has(id))byGame.set(id,{waitlist:false,appIds:[]});
    byGame.get(id).appIds.push(app);
  }
  const memberships=[...byGame.values()];
  run.diagnostics.overlap={both:memberships.filter(g=>g.waitlist&&g.appIds.length).length,
    multipleApps:memberships.filter(g=>g.appIds.length>1).length};
  run.list={complete:true,appIds:wishlist,gameIds:waitlist,byGame};
  run.mapping=mapping;
}

export async function resolveWishes(lists,api,options,run){
  const {wishlist,library}=lists;
  const apps=[...new Set([...wishlist,...library])].sort(byNumber),evidence=new Map();
  let mapped;
  try{
    mapped=await lookup(apps,api,{...options,evidence});
  }finally{
    // A failed lookup does not erase the independent input lists or turn a
    // batch failure into an explicit "no mapping" answer.
    joinWishes(lists,evidence,run);
    run.diagnostics.mapping={uniqueApps:apps.length,wishlist:coverage(wishlist,evidence),library:coverage(library,evidence)};
  }
  const games=[...run.list.byGame.keys()].sort();
  const owned=new Set(library.map(n=>mapped.get(n)).filter(Boolean));
  return {games,owned,library:library.map(app=>[app,mapped.get(app)??null]),
    unresolved:library.filter(n=>!mapped.has(n)).length};
}

export function verifyOwnership({collection,copies},{games,owned,unresolved},subscriptions){
  const saved=new Set(collection),byGame=new Map(),evidence=new Map();
  for(const id of games){
    const inSteam=owned.has(id)?true:unresolved?null:false;
    const inCollection=saved.has(id),subscription=subscriptions.has(id);
    const pending=copies.pending(id),redeemedCopy=copies.redeemed.has(id);
    // A redeemed record alone doesn't identify the activating account.
    // Positive evidence still blocks buying if another source has a gap.
    const status=inSteam||inCollection?"owned":pending.unredeemedCopies>0?"unredeemed":
      subscription?"subscription":inSteam===null||pending.copiesIncomplete||redeemedCopy?"unknown":"unowned";
    byGame.set(id,status);
    evidence.set(id,{inSteam,inCollection,...pending,redeemedCopy,subscription:subscription||null});
  }
  return {complete:true,byGame,evidence,unresolvedLibrary:unresolved};
}
