import {priceRoute} from "./itad.mjs";
import {evidenceKey} from "./snapshot-days.mjs";
import {normalizeOfferBatch,priceCoverage} from "./snapshot-offers.mjs";
import {instant,natural,shape} from "./snapshot-validation.mjs";
import {check} from "./values.mjs";

const size=200;
const fields=Object.keys(priceCoverage(0));
const rowIssues=["missing_deals","null_deals","invalid_deals"];
const dealIssues=new Set(["invalid_shop","invalid_discount","missing_price","invalid_renewal",
  "invalid_price","currency_mismatch","invalid_identity","invalid_terms","invalid_url","invalid_time"]);

function failure(error){
  shape(error,"route code",error?.code==="http"?"status retryAfterSeconds":"");
  check(error.route===priceRoute);
  if(error.code!=="http"){
    check(["connection","timeout","invalid_json","invalid_response"].includes(error.code));
    return;
  }
  const {status,retryAfterSeconds}=error;
  check(natural(status)&&status>=100&&status<600&&(status<200||status>=300));
  if(retryAfterSeconds!==undefined)check(status===429&&natural(retryAfterSeconds)&&retryAfterSeconds<=86400);
}

function money(n){
  check(natural(n));
  return {amount:n/100,currency:"CNY"};
}

// Reapply the collector's rules to the retained fields only. The round trip
// must reproduce *every* stored value, including explicit nulls and the order
// of same-shop offers. Object key order is immaterial.
function deal(o){
  check(o&&typeof o==="object");
  const {renewal,url}=o;
  if(url!==null){
    check(typeof url==="string"&&/^https:\/\//i.test(url)&&!/[\u0000-\u001f\u007f]/.test(url));
    const parsed=URL.parse(url);
    check(parsed&&!parsed.username&&!parsed.password);
  }
  return {shop:{id:o.shopId,name:o.shopName},editionId:o.editionId,productId:o.productId,packageId:o.packageId,
    drm:o.activation,platforms:o.platforms,license:o.license,voucher:o.voucher,url,
    renewal:renewal===null||typeof renewal==="string"?renewal:{period:renewal?.period,price:money(renewal?.priceMinor)},
    price:money(o.priceMinor),regular:o.regularMinor===null?null:money(o.regularMinor),cut:o.discountPercent,
    timestamp:o.reportedAt,startsAt:o.startsAt,expiry:o.expiresAt};
}

function received(batch,games,now){
  const {coverage:c,quarantined:q,rawOffers}=batch;
  shape(c,fields.join(" "));
  check(Object.values(c).every(natural)&&natural(q)&&natural(rawOffers));
  const rows=games.map(({gameId,offers})=>({id:gameId,deals:offers.map(deal)}));
  const normalized=normalizeOfferBatch(rows.map(r=>r.id),rows,{now});
  let missing=0,duplicates=0,badRows=0,badOffers=0;
  for(const [i,game] of games.entries()){
    const {status,issues,offers}=game,expected=normalized.games[i];
    check(evidenceKey(offers)===evidenceKey(expected.offers));
    if(status==="incomplete"){
      check(Array.isArray(issues)&&issues.length>0&&issues.every((v,j)=>
        dealIssues.has(v)&&(!j||issues[j-1]<=v)));
      badOffers+=issues.length;
    }else if(status==="invalid_row"){
      check(!offers.length&&Array.isArray(issues)&&issues.length===1&&rowIssues.includes(issues[0]));
      badRows++;
    }else if(status==="duplicate"||status==="missing"){
      check(!offers.length);
      if(status==="duplicate")duplicates++;
      else missing++;
    }else check(status===expected.status);
  }
  check(c.requestedGames===games.length&&c.receivedGames===games.length-missing&&c.missingGames===missing&&
    c.validOffers===normalized.coverage.validOffers&&c.invalidOffers>=badOffers);

  // Extra rows without a usable ID count as invalid but not as received.
  // Cross-batch quarantine replaces an entire game, including its issues.
  // Retained counters must leave enough such slots for every hidden defect.
  const invalidIds=c.returnedRows-c.receivedGames-c.unexpectedRows-c.duplicateRows;
  const hiddenRows=c.invalidRows-invalidIds-badRows;
  const localDuplicates=duplicates-q;
  check(invalidIds>=0&&hiddenRows>=0&&localDuplicates>=0&&c.duplicateRows>=localDuplicates);
  const hiddenDuplicates=c.duplicateRows>0&&!localDuplicates?1:0;
  const hiddenDeals=q-hiddenRows-hiddenDuplicates;
  check(hiddenDeals>=0&&(c.invalidOffers===badOffers||hiddenDeals>0));
  const extra=rawOffers-c.validOffers-c.invalidOffers;
  check(extra>=0&&(!extra||invalidIds||c.duplicateRows||c.unexpectedRows||hiddenDeals));
  const incomplete=missing||q||c.duplicateRows||c.unexpectedRows||c.invalidRows||c.invalidOffers;
  check(batch.status===(incomplete?"incomplete":"complete"));
}

function inspectPrices(prices,ids,start,end){
  shape(prices,"scope source market currency observedAt pricesComplete coverage batches games","error");
  const {coverage,batches,games,error}=prices,now=instant(prices.observedAt);
  check(prices.scope==="prices"&&prices.source==="itad"&&prices.market==="CN"&&prices.currency==="CNY"&&
    start<=now&&now<=end&&ids.length<=2000&&Array.isArray(games)&&games.length===ids.length&&
    Array.isArray(batches)&&batches.length===Math.ceil(ids.length/size));
  shape(coverage,fields.join(" ")+" crossBatchDuplicates failedGames skippedGames");
  check(Object.values(coverage).every(natural));
  const total={...priceCoverage(0),failedGames:0,skippedGames:0},errors=[];
  let quarantined=0,earliest=now,latest=now;
  for(const [i,batch] of batches.entries()){
    const failed=batch?.status==="failed",skipped=batch?.status==="not_started";
    shape(batch,"index requestedGames status"+(failed?" error":skipped?"":" coverage quarantined receivedAt rawOffers"));
    const part=games.slice(i*size,(i+1)*size);
    check(batch.index===i&&batch.requestedGames===part.length);
    for(const [j,game] of part.entries()){
      const issues=["incomplete","invalid_row"].includes(game?.status);
      shape(game,"gameId status offers"+(issues?" issues":""));
      check(game.gameId===ids[i*size+j]&&Array.isArray(game.offers));
      if(failed||skipped)check(game.status===(failed?"request_failed":"not_requested")&&!game.offers.length);
    }
    if(skipped){
      check(i>=2&&errors.length>0);
      total.skippedGames+=part.length;
      total.requestedGames+=part.length;
      continue;
    }
    // Two slots admit requests in order. At most one earlier batch may
    // still be outstanding at each admission. A failure closes its slot.
    const at=failed?Infinity:instant(batch.receivedAt);
    check(!total.skippedGames&&earliest!==Infinity&&at>=earliest&&(failed||at<=end));
    earliest=Math.min(latest,at);
    latest=Math.max(latest,at);
    if(failed){
      failure(batch.error);
      errors.push(batch.error);
      total.failedGames+=part.length;
      total.requestedGames+=part.length;
    }else{
      received(batch,part,now);
      quarantined+=batch.quarantined;
      for(const field of fields)total[field]+=batch.coverage[field];
    }
  }
  check(Object.keys(total).every(k=>coverage[k]===total[k]));
  // A repeated ID outside its own batch consumes two unexpected rows
  // from distinct batches. A quarantined ID needs just one foreign row.
  const foreign=coverage.crossBatchDuplicates-quarantined;
  check(foreign>=0&&2*foreign+quarantined<=total.unexpectedRows);
  for(const b of batches)if(b.coverage)
    check(foreign+b.quarantined<=total.unexpectedRows-b.coverage.unexpectedRows);
  check((error!==undefined)===(errors.length>0));
  if(errors.length){
    failure(error);
    // A partial HTTP response can close admission as invalid_response
    // before the ITAD client wraps that send failure as a transport error.
    check(errors.some(e=>evidenceKey(e)===evidenceKey(error)||
      error.code==="invalid_response"&&["connection","timeout"].includes(e.code)));
  }
  check(prices.pricesComplete===batches.every(b=>b.status==="complete"));
}

export function validatePrices(prices,ids,start,end){
  try{inspectPrices(prices,ids,start,end);}
  catch{throw Error("Invalid snapshot");}
}
