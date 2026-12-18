// Three bounded entries per installation. Stdio keeps them in process, managed
// Workers use the same encrypted vault as the configuration.
export function dealCache(store, revision = "") {
  const memory = store ? null : new Map();
  return {
    async read(slot) {
      const key = "deals:v1:" + slot;
      try {
        const entry = store ? await store.get(key) : memory.get(key);
        if (entry?.revision === revision && entry.expires > Date.now()) return entry;
      } catch {
        // A cache miss must never bypass live ownership checks.
      }
      return null;
    },
    async write(slot, value, expires) {
      const key = "deals:v1:" + slot;
      const entry = {revision, expires, value};
      try {
        // Leave space for the IV, GCM tag and base64 within D1's 2 MB row limit.
        if (new TextEncoder().encode(JSON.stringify(entry)).length > 1_250_000) return;
        if (store) await store.put(key, entry, expires);
        else memory.set(key, entry);
      } catch {
        // Optional cache writes cannot invalidate a complete live response.
      }
    }
  };
}

// Cache only public catalog fields, never current offers, subscriptions or
// personal lists. Load and flush once per tool call, including filtered pages.
export function gameInfo(api,cache){
  let loading,dirty=false;
  const pending=new Map();
  async function load(){
    const saved=await cache?.read("info");
    const entries=Array.isArray(saved?.value)?saved.value:[];
    return new Map(entries.filter(entry=>Array.isArray(entry)&&entry[1]?.expires>Date.now()));
  }
  async function fetchInfo(id){
    const records=await (loading??=load());
    const cached=records.get(id);
    if(cached)return cached.data;
    const g=await api("/games/info/v2?id="+encodeURIComponent(id),undefined,true);
    if(typeof g?.title!=="string"||!g.title.trim()||(g.id!=null&&g.id.toLowerCase()!==id))
      throw Error("Invalid game information");
    const names=xs=>Array.isArray(xs)?xs.map(x=>x?.name??x).filter(x=>typeof x==="string").slice(0,8):[];
    const data={title:g.title,type:typeof g.type==="string"?g.type:null,
      releaseDate:typeof g.releaseDate==="string"?g.releaseDate:null,
      developers:names(g.developers),publishers:names(g.publishers),
      tags:Array.isArray(g.tags)?g.tags.filter(t=>typeof t==="string"):[],
      reviews:Array.isArray(g.reviews)?g.reviews.filter(r=>typeof r?.source==="string")
        .map(({source,score,count,url})=>({source,score:Number.isFinite(score)&&score>=0&&score<=100?score:null,
          count:Number.isSafeInteger(count)?count:null,url:typeof url==="string"?url:null})):[]};
    records.set(id,{data,expires:Date.now()+3600000});
    dirty=true;
    return data;
  }
  return {
    get(id){
      if(!pending.has(id))pending.set(id,fetchInfo(id));
      return pending.get(id);
    },
    async flush(){
      if(!dirty||!cache)return;
      const entries=[...await loading].slice(-128);
      await cache.write("info",entries,entries.at(-1)[1].expires);
    }
  };
}
