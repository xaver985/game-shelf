import {uuid,ProviderError,check,retryAfter} from "./values.mjs";
import {batches,discard} from "./requests.mjs";

export function itadClient(env,send=fetch,stats,{clock=Date.now,inspect,onError}={}){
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
    let signal;
    function failure(message,kind,cause){
      const error=new ProviderError(message,route);
      // The body reader may report AbortError after the request times out.
      // Keep the category but never retain the original exception or URL.
      error.kind=signal?.aborted||cause?.name==="TimeoutError"?"timeout":kind;
      return error;
    }
    async function request(retry=false){
      checkOpen();
      if(retry&&stats)stats.retries++;
      try{
        signal=AbortSignal.timeout(timeout);
        return await send("https://api.isthereanydeal.com"+path,{
          method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,
          redirect:"manual",signal
        });
      }catch(cause){throw failure("ITAD connection failed","connection",cause);}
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
        if(r.status===429)error.retryAfterSeconds=retryAfter(r,clock());
        discard(r);
        throw error;
      }
      let data;
      try{data=await r.json();}catch(cause){throw failure("Invalid ITAD JSON","invalid_json",cause);}
      inspect?.(data,r,route);
      return data;
    }catch(error){
      // Skip further optional work after a 429, but preserve required results.
      if(error?.status===429)rateLimit??=error;
      if(!optional&&!(allowMissing&&error?.status===404))group.abort(error);
      onError?.(error);
      throw error;
    }
  }
  return Object.assign(api,{group});
}

export const priceRoute="/games/prices/v3";

function invalidPrices(api,options){
  const error=new ProviderError("Invalid prices",priceRoute);
  // Close admission here, before another slot can advance while the rejection
  // propagates through priceTable or the snapshot collector to the scheduler.
  if(!options?.optional)api.group?.abort(error);
  throw error;
}

// Snapshots need the original rows, including repeated or out-of-batch IDs.
// Share the request with priceTable without retrying a rejected table.
export async function priceRows(api,ids,market,options){
  if(!ids.length)return [];
  const rows=await api(priceRoute+"?country="+market,ids,false,options);
  if(!Array.isArray(rows))invalidPrices(api,options);
  return rows;
}

export async function priceTable(api,ids,market,options){
  const rows=await priceRows(api,ids,market,options);
  const expected=new Set(ids),found=new Map();
  for(const row of rows){
    const id=typeof row?.id==="string"?row.id.toLowerCase():null;
    if(!expected.has(id)||found.has(id)||row.deals!=null&&!Array.isArray(row.deals))
      invalidPrices(api,options);
    found.set(id,row);
  }
  return found;
}

// The optional evidence map is for a single scan. Only admitted batches get
// entries. The public return value and cache still contain confirmed IDs only.
export async function lookup(apps,api,{cache,invalid,stats,evidence,clock=Date.now}={}){
  if(apps.length>10000)throw Error("Steam list too large");
  if(!apps.length)return new Map();
  const cached=await cache?.read("mapping",stats);
  const previous=new Map(cached?.value);
  const mapped=new Map(), pending=[];
  for(const n of apps){
    if(uuid(previous.get(n))){
      mapped.set(n,previous.get(n).toLowerCase());
      evidence?.set(n,mapped.get(n));
    }else pending.push(n);
  }
  const hits=mapped.size;
  if(cache&&stats){
    stats.mappingHits+=hits;
    stats.mappingMisses+=pending.length;
  }
  const group=api.group??new AbortController();
  await batches(pending,500,async batch=>{
    const keys=batch.map(n=>"app/"+n);
    if(evidence)for(const n of batch)evidence.set(n,"failed");
    const table=await api("/lookup/id/shop/61/v1",keys);
    const expected=evidence&&new Set(keys);
    if(!table||typeof table!=="object"||Array.isArray(table)||
      expected&&Object.keys(table).some(key=>!expected.has(key))){
      // Stop the other slot before the rejection reaches the batch scheduler.
      const error=Error("Invalid lookup");
      group.abort(error);
      throw error;
    }
    for(const n of batch){
      const key="app/"+n,id=table[key];
      if(uuid(id))mapped.set(n,id.toLowerCase());
      else if(id!=null)invalid?.add(n);
      evidence?.set(n,!Object.hasOwn(table,key)?"missing":id===null?null:mapped.get(n)??"invalid");
    }
  },group);
  // Keep only confirmed mappings. Adding an app must not extend stale entries.
  if(cache&&mapped.size>hits)
    await cache.write("mapping",[...mapped],cached?.expires??clock()+6*3600_000,stats);
  return mapped;
}
