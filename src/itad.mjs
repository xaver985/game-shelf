import {uuid,ProviderError,check} from "./values.mjs";
import {batches} from "./requests.mjs";

export function itadClient(env,send=fetch,stats){
  // A client lives for a single call. Concurrent private reads share the
  // token lookup, and only the first 401 for that lookup starts a refresh.
  let access;
  async function authorize(rejected){
    return env.getAccess?env.getAccess(rejected):env.ITAD_ACCESS_TOKEN;
  }
  async function api(path,body,keyOnly=false,timeout=15000){
    const headers={Accept:"application/json"};
    let credential;
    if(body||keyOnly){
      check(env.ITAD_API_KEY,"Set ITAD_API_KEY");
      headers["ITAD-API-Key"]=env.ITAD_API_KEY;
      headers["Content-Type"]="application/json";
    }else{
      access??=authorize();
      credential=access;
      const token=await credential;
      check(token,"Authorize ITAD first");
      headers.Authorization="Bearer "+token;
    }
    const route=path.split("?")[0];
    const request=async()=>{
      try{return await send("https://api.isthereanydeal.com"+path,{
        method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,
        redirect:"manual",signal:AbortSignal.timeout(timeout)
      });}catch{throw new ProviderError("ITAD connection failed",route);}
    };
    let r=await request();
    if(!body && !keyOnly && r.status===401 && env.getAccess){
      await r.body?.cancel();
      const rejected=await credential;
      if(access===credential)access=authorize(rejected);
      const fresh=await access;
      check(fresh,"Authorize ITAD first");
      headers.Authorization="Bearer "+fresh;
      if(stats)stats.retries++;
      r=await request();
    }
    if(!r.ok){
      // A page can contain many missing details. Release each response stream.
      await r.body?.cancel();
      throw new ProviderError("ITAD HTTP "+r.status,route,r.status);
    }
    try{return await r.json();}catch{throw new ProviderError("Invalid ITAD JSON",route);}
  }
  return api;
}

export async function priceTable(api,ids,market){
  if(!ids.length)return new Map();
  const rows=await api("/games/prices/v3?country="+market,ids);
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
  });
  // Keep only confirmed mappings. Adding an app must not extend stale entries.
  if(cache&&mapped.size>hits)
    await cache.write("mapping",[...mapped],cached?.expires??Date.now()+6*3600_000,stats);
  return mapped;
}
