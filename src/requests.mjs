// Abort closes admission, including in nested groups. Keep the first error
// and join every started task before the caller snapshots metrics.
async function collect(items,visit,limit,group=new AbortController()){
  const results=new Array(items.length);
  let next=0;
  async function runner(){
    while(!group.signal.aborted&&next<items.length){
      const i=next++;
      try{results[i]=await visit(items[i]);}
      catch(error){group.abort(error);}
    }
  }
  await Promise.all(Array.from({length:Math.min(limit,items.length)},runner));
  group.signal.throwIfAborted();
  return results;
}

export function together(jobs,group){
  return collect(jobs,start=>start(),jobs.length,group);
}

export function mapTwo(items,visit,group){
  return collect(items,visit,2,group);
}

export function batches(items,size,visit,group){
  const starts=Array.from({length:Math.ceil(items.length/size)},(_,i)=>i*size);
  return mapTwo(starts,i=>visit(items.slice(i,i+size)),group);
}

// Ignore cancellation failures on discarded HTTP bodies. A failed stream
// must not replace the provider error or hold up the other branches.
export function discard(response){
  try{void response.body?.cancel().catch(()=>{});}catch{}
}

// Count only tool data requests, including retries. No URLs or arguments.
export function measureRequests(send){
  const start=Date.now();
  const stats={requests:0,failedRequests:0,retries:0,mappingHits:0,mappingMisses:0,
    priceHits:0,priceMisses:0,infoHits:0,infoMisses:0,cacheReadErrors:0,cacheWriteErrors:0,cacheOversize:0};
  async function request(url,options){
    stats.requests++;
    try{
      const response=await send(url,options);
      if(!response.ok)stats.failedRequests++;
      return response;
    }catch(error){
      stats.failedRequests++;
      throw error;
    }
  }
  return {request,stats,snapshot:()=>({...stats,elapsedMs:Math.max(0,Date.now()-start)})};
}
