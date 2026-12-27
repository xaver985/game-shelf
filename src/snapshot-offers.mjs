import {moneyUnits} from "./budget.mjs";
import {check,money,timestamp,uuid,validCut} from "./values.mjs";

const text=value=>typeof value==="string"&&value.trim().length>0;
const positiveId=value=>Number.isSafeInteger(value)&&value>0;
const iso=ms=>ms===null?null:new Date(ms).toISOString();
const compare=(a,b)=>a<b?-1:a>b?1:0;

// A tie-breaker for reproducible output only. Never merge listings by name,
// URL or price, even when the same shop sells several editions of one game.
function byValue(a,b){
  return compare(JSON.stringify(a),JSON.stringify(b));
}

function labels(items){
  if(items==null)return null;
  if(!Array.isArray(items))return;
  if(!items.length)return null;
  const result=[];
  for(const item of items){
    const {id,name}=item??{};
    if(id==null&&!text(name))return;
    if(id!=null&&!positiveId(id))return;
    result.push({id:id??null,name:text(name)?name:null});
  }
  return result.sort(byValue);
}

// Only explicit DRM evidence may supply activation. Edition/product/package
// IDs, license, renewal and startsAt are optional enrichment, not guaranteed
// prices/v3 fields. Never derive them from the shop, OS, URL or timestamp.
function normalizeDeal(deal,editionId,currency,units,now){
  if(!positiveId(deal?.shop?.id))return "invalid_shop";
  if(!validCut(deal.cut))return "invalid_discount";
  const {price,regular,renewal}=deal;
  if(price==null)return "missing_price";
  if(renewal!=null&&!text(renewal)&&(!text(renewal.period)||!renewal.price))
    return "invalid_renewal";
  // Only amount has a known currency scale here. Do not guess amountInt's unit.
  for(const value of [price,regular,renewal?.price]){
    if(value==null)continue;
    if(!money(value))return "invalid_price";
    if(value.currency!==currency)return "currency_mismatch";
    if(units(value.amount)===null)return "invalid_price";
  }
  // Percentages can be rounded. Check the direction of a saving and the
  // zero-price boundary without recomputing an exact percentage.
  if(deal.cut===100&&price.amount>0||deal.cut>0&&regular&&price.amount>=regular.amount)
    return "invalid_discount";
  const edition=deal.editionId??editionId;
  for(const key of [edition,deal.productId,deal.packageId]){
    if(key!=null&&!text(key)&&!positiveId(key))return "invalid_identity";
  }
  const activation=labels(deal.drm),platforms=labels(deal.platforms);
  if(activation===undefined||platforms===undefined||
    (deal.license!=null&&!text(deal.license))||(deal.voucher!=null&&typeof deal.voucher!=="string"))
    return "invalid_terms";
  if(deal.url!=null&&(!text(deal.url)||!URL.canParse(deal.url)||new URL(deal.url).protocol!=="https:"))
    return "invalid_url";

  // ITAD's timestamp is not proof of the promotion's start time.
  const [reported,start,end]=[deal.timestamp,deal.startsAt,deal.expiry].map(s=>s==null?null:timestamp(s));
  if([reported,start,end].some(Number.isNaN)||(start!==null&&end!==null&&end<=start))
    return "invalid_time";
  const state=end!==null&&end<=now?"expired":start!==null&&start>now?"upcoming":"active";
  return {
    shopId:deal.shop.id,shopName:text(deal.shop.name)?deal.shop.name:null,
    editionId:edition??null,productId:deal.productId??null,packageId:deal.packageId??null,
    activation,platforms,license:deal.license??null,voucher:text(deal.voucher)?deal.voucher:null,
    renewal:renewal?.price?{period:renewal.period,priceMinor:units(renewal.price.amount)}:renewal??null,
    priceMinor:units(price.amount),regularMinor:regular?units(regular.amount):null,
    discountPercent:deal.cut,reportedAt:iso(reported),startsAt:iso(start),expiresAt:iso(end),
    state,url:deal.url??null
  };
}

function normalizeGame(gameId,row,currency,units,now,coverage){
  const offers=[],issues=[];
  for(const deal of row.deals){
    const offer=normalizeDeal(deal,row.editionId,currency,units,now);
    if(typeof offer==="string")issues.push(offer);
    else offers.push(offer);
  }
  offers.sort((a,b)=>a.shopId-b.shopId||byValue(a,b));
  coverage.validOffers+=offers.length;
  coverage.invalidOffers+=issues.length;
  if(issues.length)return {gameId,status:"incomplete",offers,issues:issues.sort()};
  const active=offers.filter(o=>o.state==="active");
  const status=!offers.length?"no_offers":!active.length?"inactive_only":
    active.some(o=>o.discountPercent>0)?"discounted":"no_discount";
  return {gameId,status,offers};
}

// Validate the entire input before splitting it so a duplicate cannot end up
// in two otherwise valid requests. Never reconstruct the request from rows.
export function checkedPriceIds(requestedIds,market,currency,now){
  check(typeof market==="string"&&/^[A-Z]{2}$/.test(market)&&
    typeof currency==="string"&&/^[A-Z]{3}$/.test(currency),"Invalid price market");
  check(Number.isSafeInteger(now)&&Number.isFinite(new Date(now).getTime()),"Invalid observation time");
  check(Array.isArray(requestedIds),"Invalid requested IDs");
  const ids=Array.from(requestedIds,value=>{
    check(uuid(value),"Invalid requested IDs");
    return value.toLowerCase();
  }).sort();
  check(new Set(ids).size===ids.length,"Duplicate requested IDs");
  return ids;
}

export function priceCoverage(requestedGames,returnedRows=0){
  return {requestedGames,returnedRows,receivedGames:0,missingGames:0,
    unexpectedRows:0,duplicateRows:0,invalidRows:0,validOffers:0,invalidOffers:0};
}

/**
 * Reconcile one ITAD /games/prices/v3 response (raw rows or priceTable's Map)
 * with its exact request. now is the observation time in epoch milliseconds.
 * Source, market, currency and time apply to every offer in the batch.
 * Completeness refers only to the requested IDs, not the upstream wishlist.
 * Invalid batches keep usable observations without choosing among duplicates.
 */
export function normalizeOfferBatch(requestedIds,rows,{market="CN",currency="CNY",now=Date.now()}={}){
  const ids=checkedPriceIds(requestedIds,market,currency,now);
  const expected=new Set(ids);
  const {units}=moneyUnits(currency);
  const found=new Map();
  const table=rows instanceof Map;
  const invalidResponse=!table&&!Array.isArray(rows);
  const returnedRows=invalidResponse?0:table?rows.size:rows.length;
  const coverage=priceCoverage(ids.length,returnedRows);
  if(!invalidResponse){
    for(const [key,row] of rows.entries()){
      if(!uuid(row?.id)||table&&(!uuid(key)||key.toLowerCase()!==row.id.toLowerCase())){
        coverage.invalidRows++;
        continue;
      }
      const gameId=row.id.toLowerCase();
      if(!expected.has(gameId)){coverage.unexpectedRows++;continue;}
      if(found.has(gameId)){
        coverage.duplicateRows++;
        found.set(gameId,null);
      }else found.set(gameId,row);
    }
  }
  // receivedGames counts distinct requested IDs, even if a row has bad deals.
  // An unexpected or repeated row cannot compensate for a missing game.
  coverage.receivedGames=found.size;
  coverage.missingGames=ids.length-found.size;
  const games=ids.map(gameId=>{
    const row=found.get(gameId);
    if(row===undefined)return {gameId,status:"missing",offers:[]};
    if(row===null)return {gameId,status:"duplicate",offers:[]};
    if(!Array.isArray(row.deals)){
      coverage.invalidRows++;
      const issue=!Object.hasOwn(row,"deals")?"missing_deals":row.deals===null?"null_deals":"invalid_deals";
      return {gameId,status:"invalid_row",offers:[],issues:[issue]};
    }
    return normalizeGame(gameId,row,currency,units,now,coverage);
  });
  const complete=!invalidResponse&&!coverage.missingGames&&!coverage.unexpectedRows&&
    !coverage.duplicateRows&&!coverage.invalidRows&&!coverage.invalidOffers;
  return {source:"itad",market,currency,observedAt:iso(now),complete,coverage,games,
    ...(invalidResponse?{error:"invalid_response"}:{})};
}
