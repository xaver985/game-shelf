import {uuid,ProviderError,check,retryAfter} from "./values.mjs";
import {batches,discard} from "./requests.mjs";

export function itadClient(env,send=fetch,stats){
  // Each tool call has its own admission signal and shared token lookup.
  const group=new AbortController();
  let access,rateLimit;
  async function authorize(rejected){
    return env.getAccess?env.getAccess(rejected,group.signal):env.ITAD_ACCESS_TOKEN;
  }
  async function api(path,body,keyOnly=false,options={}){
    const {timeout=15000,optional=false,allowMissing=false}=typeof options==="number"?{timeout:options}:options;
    const route=path.split("?")[0];
    const headers={Accept:"application/json"};
    function checkOpen(){
      group.signal.throwIfAborted();
      if(optional&&rateLimit)throw rateLimit;
    }
    async function request(retry=false){
      checkOpen();
      if(retry&&stats)stats.retries++;
      try{return await send("https://api.isthereanydeal.com"+path,{
        method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,
        redirect:"manual",signal:AbortSignal.timeout(timeout)
      });}catch{throw new ProviderError("ITAD connection failed",route);}
    }
    try{
      checkOpen();
      let credential,token;
      if(body||keyOnly){
        check(env.ITAD_API_KEY,"Set ITAD_API_KEY");
        headers["ITAD-API-Key"]=env.ITAD_API_KEY;
        headers["Content-Type"]="application/json";
      }else{
        access??=authorize();
        credential=access;
        token=await credential;
        check(token,"Authorize ITAD first");
        headers.Authorization="Bearer "+token;
      }
      let r=await request();
      if(credential&&r.status===401&&env.getAccess){
        discard(r);
        checkOpen();
        // Only the first 401 for this credential starts a refresh. Join it
        // through writeback and unlock, then recheck before spending a retry.
        if(access===credential)access=authorize(token);
        const fresh=await access;
        check(fresh,"Authorize ITAD first");
        headers.Authorization="Bearer "+fresh;
        r=await request(true);
      }
      if(!r.ok){
        const error=new ProviderError("ITAD HTTP "+r.status,route,r.status);
        if(r.status===429)error.retryAfterSeconds=retryAfter(r);
        discard(r);
        throw error;
      }
      try{return await r.json();}catch{throw new ProviderError("Invalid ITAD JSON",route);}
    }catch(error){
      // Skip further optional work after a 429, but preserve required results.
      if(error?.status===429)rateLimit??=error;
      if(!optional&&!(allowMissing&&error?.status===404))group.abort(error);
      throw error;
    }
  }
  return Object.assign(api,{group});
}

export async function priceTable(api,ids,market,options){
  if(!ids.length)return new Map();
  const rows=await api("/games/prices/v3?country="+market,ids,false,options);
  const expected=new Set(ids),found=new Map();
  if(!Array.isArray(rows))throw new ProviderError("Invalid prices","/games/prices/v3");
  for(const row of rows){
    const id=typeof row?.id==="string"?row.id.toLowerCase():null;
    if(!expected.has(id)||found.has(id)||row.deals!=null&&!Array.isArray(row.deals))
      throw new ProviderError("Invalid prices","/games/prices/v3");
    found.set(id,row);
  }
  return found;
}

export async function lookup(apps,api,{cache,invalid,stats}={}){
  if(apps.length>10000)throw Error("Steam list too large");
  if(!apps.length)return new Map();
  const cached=await cache?.read("mapping",stats);
  const previous=new Map(cached?.value);
  const mapped=new Map(), pending=[];
  for(const n of apps){
    if(uuid(previous.get(n)))mapped.set(n,previous.get(n).toLowerCase());
    else pending.push(n);
  }
  const hits=mapped.size;
  if(cache&&stats){
    stats.mappingHits+=hits;
    stats.mappingMisses+=pending.length;
  }
  await batches(pending,500,async batch=>{
    const table=await api("/lookup/id/shop/61/v1",batch.map(n=>"app/"+n));
    if(!table||typeof table!=="object"||Array.isArray(table))throw Error("Invalid lookup");
    for(const n of batch){
      const id=table["app/"+n];
      if(uuid(id))mapped.set(n,id.toLowerCase());
      else if(id!=null)invalid?.add(n);
    }
  },api.group);
  // Keep only confirmed mappings. Adding an app must not extend stale entries.
  if(cache&&mapped.size>hits)
    await cache.write("mapping",[...mapped],cached?.expires??Date.now()+6*3600_000,stats);
  return mapped;
}
