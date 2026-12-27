// Instrument only the local binding boundary. Never record argument data.
export function monitor(db,intercept=(_sql,execute)=>execute()){
  const stats={reads:0,writes:0,maxParams:0,maxBlob:0};
  function observe(value){
    const size=Array.isArray(value)?value.length:value?.byteLength;
    if(size)stats.maxBlob=Math.max(stats.maxBlob,size);
  }
  return {stats,prepare(sql){
    const statement=db.prepare(sql);
    return {bind(...args){
      const bound=statement.bind(...args);
      return {all:()=>invoke("all"),run:()=>invoke("run")};
      function invoke(method){
        return intercept(sql,async()=>{
          stats[method==="run"?"writes":"reads"]++;
          stats.maxParams=Math.max(stats.maxParams,args.length);
          args.forEach(observe);
          const result=await bound[method]();
          for(const row of result.results??[])Object.values(row).forEach(observe);
          return result;
        });
      }
    }};
  }};
}
