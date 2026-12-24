// Keep at most two tasks in flight. A free slot can take the next item
// immediately. A rejected task stops both runners from starting more work.
export async function mapTwo(items,visit){
  const results=new Array(items.length);
  let next=0;
  async function runner(){
    while(next<items.length){
      const i=next++;
      try{results[i]=await visit(items[i]);}
      catch(error){next=items.length;throw error;}
    }
  }
  await Promise.all([runner(),runner()]);
  return results;
}

export function batches(items,size,visit){
  const starts=Array.from({length:Math.ceil(items.length/size)},(_,i)=>i*size);
  return mapTwo(starts,i=>visit(items.slice(i,i+size)));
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
