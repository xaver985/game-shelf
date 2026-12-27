import {priceRoute,priceRows} from "./itad.mjs";
import {batches} from "./requests.mjs";
import {checkedPriceIds,normalizeOfferBatch,priceCoverage} from "./snapshot-offers.mjs";
import {ProviderError,uuid} from "./values.mjs";

const size=200;

// Only expose the fixed provider route and sanitized transport details.
function diagnostic(error){
  if(!(error instanceof ProviderError))throw error;
  const info={route:priceRoute,code:"invalid_response"};
  if(["connection","timeout","invalid_json"].includes(error.kind))info.code=error.kind;
  if(error.status){
    info.code="http";
    info.status=error.status;
    if(error.status===429&&error.retryAfterSeconds!==undefined)
      info.retryAfterSeconds=error.retryAfterSeconds;
  }
  return info;
}

/**
 * Collect just the supplied ITAD IDs using a fresh itadClient for this run.
 * pricesComplete says nothing about wishlist pagination, mapping or ownership.
 * Missing rows and bad offers leave inspectable data. A failed request stops
 * admission and the shared scheduler drains both slots before we summarize.
 */
export async function collectPriceBatches(requestedIds,api,{market="CN",currency="CNY",clock,now=Date.now()}={}){
  const ids=checkedPriceIds(requestedIds,market,currency,now);
  const pages=[],seen=new Map(),repeated=new Set();
  let error;
  try{
    await batches(ids,size,async part=>{
      // Admission is ordered, completion is not. Keep successful siblings
      // even when batches() ultimately rejects with the first failure.
      const page={index:pages.length,requestedGames:part.length};
      pages.push(page);
      try{
        const rows=await priceRows(api,part,market);
        // Keep the common valuation instant separate from response times
        // and count deals before rejecting duplicate or unexpected rows.
        if(clock)page.receivedAt=new Date(clock()).toISOString();
        page.rawOffers=0;
        for(const row of rows){
          if(Array.isArray(row?.deals))page.rawOffers+=row.deals.length;
          if(!uuid(row?.id))continue;
          const id=row.id.toLowerCase();
          if(seen.has(id)&&seen.get(id)!==page.index)repeated.add(id);
          else seen.set(id,page.index);
        }
        page.result=normalizeOfferBatch(part,rows,{market,currency,now});
      }catch(cause){
        page.error=diagnostic(cause);
        throw cause;
      }
    },api.group);
  }catch(cause){
    error=diagnostic(cause);
  }

  const games=[],reports=[];
  const coverage={...priceCoverage(ids.length),crossBatchDuplicates:repeated.size,failedGames:0,skippedGames:0};
  for(let start=0;start<ids.length;start+=size){
    const index=start/size,page=pages[index],result=page?.result;
    if(!result){
      const part=ids.slice(start,start+size);
      coverage[page?"failedGames":"skippedGames"]+=part.length;
      reports.push(page?{...page,status:"failed"}:{index,requestedGames:part.length,status:"not_started"});
      for(const gameId of part)games.push({gameId,status:page?"request_failed":"not_requested",offers:[]});
      continue;
    }
    // A row in the wrong batch never fills a gap. Quarantine the original
    // too if another batch repeated it, regardless of which arrived first.
    let quarantined=0;
    for(const game of result.games){
      if(repeated.has(game.gameId)&&game.status!=="missing"){
        quarantined++;
        result.coverage.validOffers-=game.offers.length;
        games.push({gameId:game.gameId,status:"duplicate",offers:[]});
      }else games.push(game);
    }
    for(const [key,value] of Object.entries(result.coverage)){
      if(key!=="requestedGames")coverage[key]+=value;
    }
    reports.push({index,requestedGames:page.requestedGames,status:result.complete&&!quarantined?"complete":"incomplete",
      coverage:result.coverage,quarantined,...(clock?{receivedAt:page.receivedAt,rawOffers:page.rawOffers}:{})});
  }
  return {scope:"prices",source:"itad",market,currency,observedAt:new Date(now).toISOString(),
    pricesComplete:!error&&reports.every(page=>page.status==="complete"),
    coverage,batches:reports,games,...(error?{error}:{})};
}
