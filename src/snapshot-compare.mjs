import {evidenceKey,selectDays} from "./snapshot-days.mjs";
import {timestamp} from "./values.mjs";

const hour=3600000;
const key=JSON.stringify;
const order=(a,b)=>a<b?-1:a>b?1:0;
const labels=values=>values?.map(v=>v.id??v.name).sort()??null;
const conditions=o=>[labels(o.activation),labels(o.platforms),o.license,o.voucher,
  o.renewal?.period?[o.renewal.period,o.renewal.priceMinor]:o.renewal];
const termsLabels=["activation_changed","platforms_changed","license_changed","voucher_changed","renewal_changed"];

// A label with an ID contributes just that ID. In a mixed list, changes
// among the remaining names may only reflect missing or newly supplied IDs.
const namesOnly=values=>values.filter(v=>typeof v==="string");
function uncertainTerm(label,a,b){
  if(label==="voucher_changed")return false; // null is an offer without a code
  if(a===null||b===null)return a!==b;
  if(label==="renewal_changed")return Array.isArray(a)!==Array.isArray(b);
  return Array.isArray(a)&&key(namesOnly(a))!==key(namesOnly(b));
}

// A voucher may affect the payable amount without affecting the published cut.
// Allow half a percentage point and half a minor unit of rounding.
export function discount({priceMinor:price,regularMinor:regular,discountPercent:cut,voucher}){
  if(voucher!==null)return "voucher";
  // A partial cut alone cannot explain a zero price, even without a list price.
  if(price===0&&cut>0&&cut<100)return "conflict";
  if(!regular)return "unverified";
  if(price===regular&&cut===0)return "regular";
  if(price===0)return cut===100?"discounted":"conflict";
  if(price>=regular||cut===100)return "conflict";
  if(Math.abs((regular-price)*100-regular*cut)>regular/2+50)return "conflict";
  return cut>0?"discounted":"unverified";
}

function timing(offer,observed,at){
  const start=offer.startsAt===null?null:timestamp(offer.startsAt);
  const end=offer.expiresAt===null?null:timestamp(offer.expiresAt);
  const state=end!==null&&end<=observed?"expired_at_sample":end!==null&&end<=at?"expired_since_sample":
    start!==null&&start>at?"upcoming":"active";
  const urgency=state!=="active"?null:end===null?"unknown":end-at<=24*hour?"24h":end-at<=48*hour?"48h":"later";
  return {state,urgency,end};
}

function add(map,id,row){
  if(!map.has(id))map.set(id,[]);
  map.get(id).push(row);
}

// Keep all normalized evidence. Only identical observations collapse here.
// Price, title, display order and URLs never participate in pairing.
function indexGame(game,observed,at){
  const rows=[],allShops=new Map(),shops=new Map(),products=new Map(),exact=new Map(),seen=new Set();
  for(const offer of game.offers){
    const evidence=evidenceKey(offer);
    if(seen.has(evidence))continue;
    seen.add(evidence);
    const {shopId,editionId,productId,packageId}=offer;
    const identified=editionId!==null||productId!==null||packageId!==null;
    const product=[editionId,productId,packageId];
    const terms=conditions(offer);
    const row={offer,identified,terms,product:key([shopId,product]),match:key([shopId,product,terms]),
      basis:key([product,terms]),discount:discount(offer),...timing(offer,observed,at)};
    rows.push(row);
    add(allShops,shopId,row);
    // Only active observations can compete for a match. Keep inactive rows
    // as evidence of previous coverage and for the report's time diagnostics.
    if(row.state!=="active")continue;
    add(shops,shopId,row);
    add(products,row.product,row);
    add(exact,row.match,row);
  }
  let minimum=null,best=[];
  for(const row of rows){
    const {shopId,priceMinor}=row.offer;
    if(row.state!=="active")continue;
    row.ambiguous=exact.get(row.match).length>1||!row.identified&&shops.get(shopId).length>1;
    if(minimum===null||priceMinor<minimum){minimum=priceMinor;best=[];}
    if(priceMinor===minimum)best.push(row);
  }
  return {rows,allShops,shops,products,exact,minimum,best};
}

const credible=row=>!row.ambiguous&&row.discount!=="conflict";
const uncertainBasis=reason=>["terms_unknown","identity_unknown","mapping_changed"].includes(reason);
// A window entirely between observations was never in the live sample.
const expiredFromSample=row=>row.state==="expired_since_sample"&&row.offer.state==="active";
const sellers=rows=>[...new Set(rows.map(r=>r.offer.shopId))].sort((a,b)=>a-b);

function lowest(now,then){
  const current=now.minimum,previous=then?.minimum??null;
  const today=now.best.filter(row=>credible(row)&&!row.exclusion&&!uncertainBasis(row.entry.reason));
  const prior=then?.best.filter(credible)??[];
  // A different edition or payment plan may have become cheapest.
  const comparable=today.some(a=>prior.some(b=>a.basis===b.basis&&(a.identified||a.offer.shopId===b.offer.shopId)));
  // Preserve all tied observations for diagnostics. A trusted seller does
  // not vouch for the other sellers at that price.
  const observed={currentMinor:current,previousMinor:previous,deltaMinor:comparable?current-previous:null,
    shopIds:sellers(now.best),previousShopIds:sellers(then?.best??[])};
  const changed=today.length>0&&prior.length>0&&key(sellers(today))!==key(sellers(prior));
  const eligibilityOnly=changed&&key(observed.shopIds)===key(observed.previousShopIds);
  return {observed,shopsChanged:changed&&!eligibilityOnly,eligibilityOnly};
}

function membershipChange(id,today,previous){
  const apps=today.byGame.get(id)??[];
  const remapped=apps.some(app=>previous.byApp.has(app)&&previous.byApp.get(app)!==id);
  // A new direct listing or another, newly listed app may coincide with a
  // remap. Only a genuinely new source item can establish new membership.
  const added=!previous.expected.has(id)&&(today.direct.has(id)||apps.some(app=>!previous.byApp.has(app)));
  return {remapped,added};
}

// A missing identifier on either side does not establish a new edition.
function identityChange(offer,shop){
  const different=k=>offer[k]!==null&&shop.every(r=>r.offer[k]!==null&&r.offer[k]!==offer[k]);
  if(different("editionId"))return "new_edition";
  if(different("productId")||different("packageId"))return "new_product";
  return "identity_unknown";
}

function match(row,now,then,added){
  const {shopId}=row.offer;
  if(!then)return {reason:added?"new_game":"mapping_changed"};
  if(!then.shops.size)return {reason:"no_previous_offer"};
  const shop=then.shops.get(shopId);
  const coverage=then.allShops.get(shopId);
  if(!shop)return {reason:coverage?"previous_inactive":"new_shop"};
  const exact=then.exact.get(row.match);
  if(exact){
    if(exact[0].ambiguous)return {reason:"ambiguous"};
    return {before:exact[0],rule:row.identified?"product":"single_listing"};
  }
  const product=then.products.get(row.product);
  if(product){
    if(product.length!==1||now.products.get(row.product)?.length!==1||product[0].ambiguous)
      return {reason:"ambiguous"};
    const prior=product[0].terms;
    if(termsLabels.some((label,i)=>uncertainTerm(label,row.terms[i],prior[i])))
      return {before:product[0],reason:"terms_unknown"};
    const changed=termsLabels.filter((_,i)=>key(row.terms[i])!==key(prior[i]));
    return {before:product[0],changed};
  }
  if(coverage.some(r=>r.product===row.product))return {reason:"previous_inactive"};
  return {reason:identityChange(row.offer,shop)};
}

// Check earlier evidence at its own observation time. A same-day sample
// can veto a conclusion, but is never a price baseline.
function exclusionEvidence(run,members,id){
  if(!run)return {};
  const game=run.games.get(id);
  if(game)return {reference:indexGame(game,run.observed,run.observed)};
  const {remapped,added}=membershipChange(id,members,run.members);
  return remapped&&!added?{reason:"mapping_changed"}:{};
}

// A reliable exact match takes precedence. Otherwise every credible plan
// may supply a field without agreeing on its value. Never select a price
// or combine different fields across listings.
function sharedTermGap(row,now,reference){
  const variants=reference.products.get(row.product);
  if(!variants||variants.length===1&&now.products.get(row.product)?.length===1)return false;
  const exact=reference.exact.get(row.match)?.[0];
  if(exact&&credible(exact))return false;
  const candidates=variants.filter(credible);
  if(!candidates.length)return false;
  return termsLabels.some((label,i)=>{
    const current=row.terms[i],term=candidates[0].terms[i];
    if(!uncertainTerm(label,current,term))return false;
    if(current===null)return candidates.every(other=>other.terms[i]!==null);
    // A period alone no longer proves the renewal amount. For a mixed
    // label list require both fewer IDs and more unresolved names on the
    // same field, without matching names to particular IDs.
    if(label==="renewal_changed"&&typeof current==="string"&&
      candidates.every(other=>Array.isArray(other.terms[i])))return true;
    if(label!=="renewal_changed"&&Array.isArray(current)){
      const names=namesOnly(current).length;
      if(names&&candidates.every(other=>{
        const prior=other.terms[i];
        if(!prior)return false;
        const unresolved=namesOnly(prior).length;
        return unresolved<names&&prior.length-unresolved>current.length-names;
      }))return true;
    }
    const value=key(term);
    return candidates.every(other=>key(other.terms[i])===value);
  });
}

// A conflicting listing alone cannot make a different product unclear.
function pastExclusion(row,now,reference){
  if(!reference)return null;
  if(sharedTermGap(row,now,reference))return "terms_unknown";
  const {before,reason}=match(row,now,reference);
  if(reason==="terms_unknown"&&credible(before))return reason;
  if(reason==="identity_unknown"||reason==="previous_inactive"){
    // A stale exact match cannot vouch for the live product. Require one
    // credible listing compatible with every identifier, all on that row.
    const shop=reference.shops.get(row.offer.shopId);
    if(shop?.some(other=>credible(other)&&identityChange(row.offer,[other])==="identity_unknown"))
      return "identity_unknown";
  }
  return null;
}

function sameEvidence(a,b){
  return ["priceMinor","regularMinor","discountPercent","startsAt","expiresAt"].every(k=>a[k]===b[k]);
}

function compareRow(row,now,then,mode,ownershipChanged,added){
  const result={status:"observed",labels:[],deltaMinor:null,unchangedDays:0};
  if(row.state!=="active")return {...result,status:"inactive"};
  if(row.ambiguous)return {...result,status:"incomparable",reason:"ambiguous"};
  if(row.exclusion)return {...result,status:"incomparable",reason:row.exclusion};
  if(mode!=="adjacent"&&mode!=="gap")return result;
  const {before,rule,changed,reason}=match(row,now,then,added);
  if(!before){
    if(reason.startsWith("new_")){
      if(mode==="adjacent")return {...result,status:"changed",labels:[reason]};
      return {...result,status:"incomparable",reason:"no_prior_match"};
    }
    return {...result,status:"incomparable",reason};
  }
  result.previous=before.offer;
  if(reason)return {...result,status:"incomparable",reason};
  if(changed)return {...result,status:mode==="gap"?"between_dates":"changed",labels:changed};
  const {offer}=row,prior=before.offer;
  const delta=offer.priceMinor-prior.priceMinor;
  if(delta&&(row.discount==="conflict"||before.discount==="conflict"))
    return {...result,status:"incomparable",reason:"conflicting_discount"};
  result.match=rule;
  result.deltaMinor=delta;
  const flags=result.labels;
  if(mode==="gap"){
    if(delta)flags.push(delta<0?"observed_lower":"observed_higher");
    return {...result,status:"between_dates"};
  }
  if(delta)flags.push(delta<0?"price_drop":"price_rise");
  if(delta<0&&before.discount==="regular"&&row.discount==="discounted")flags.push("new_promotion");
  if(delta>0&&before.discount==="discounted"&&row.discount==="regular")flags.push("regular_restored");
  if(offer.regularMinor!==prior.regularMinor)flags.push("regular_changed");
  if(!delta&&offer.discountPercent!==prior.discountPercent)flags.push("discount_changed");
  if(offer.expiresAt!==prior.expiresAt||offer.startsAt!==prior.startsAt)flags.push("window_changed");
  if(ownershipChanged)flags.push("ownership_changed");
  if(flags.length)return {...result,status:"changed"};
  if(row.discount==="conflict")return {...result,status:"incomparable",reason:"conflicting_discount"};
  return {...result,status:"unchanged",unchangedDays:2};
}

function sameListing(row,game){
  const last=game?.exact.get(row.match)?.[0];
  return last&&!last.ambiguous&&sameEvidence(row.offer,last.offer);
}

function streak(row,older,owner){
  let days=2;
  for(const {game,ownership} of older){
    if(ownership!==owner||!sameListing(row,game))break;
    days++;
  }
  return days;
}

// A missing historical match prevents a delta, not a verified deadline.
// A missing page elsewhere leaves a known item visible but blocks purchases.
function disqualify(today,mode,reportDate,group,gameId,owner){
  const {summary,members,pricesConsistent,ownershipSourceComplete}=today;
  if(summary.date!==reportDate)return "stale";
  if(mode==="ambiguous_day")return mode;
  if(group!=="paid")return "not_paid";
  if(!members.expected.has(gameId))return "outside_list";
  if(owner!=="unowned")return "ownership";
  // Only a listed, positively unowned item can reach this point. A missing
  // sibling is not a source failure, and never enables a purchase or a delta.
  return summary.gaps.find(g=>{
    if(g==="prices_incomplete")return !pricesConsistent;
    if(g==="ownership_unknown")return !ownershipSourceComplete;
    return g!=="missing_pages"&&g!=="mapping_incomplete";
  })??null;
}

function promotionIssue(row,comparison){
  if(row.ambiguous)return "ambiguous";
  if(row.discount!=="discounted")return row.discount;
  if(!row.offer.priceMinor)return "zero_price";
  if(uncertainBasis(comparison.reason))return comparison.reason;
  return null;
}

function presentation(row,comparison,problem,complete){
  const issue=problem??promotionIssue(row,comparison);
  const ineligibleReason=issue??(row.state==="active"?null:row.state);
  const reminder=!ineligibleReason&&(row.urgency==="24h"||row.urgency==="48h")?row.urgency:null;
  const highlight=reminder||!issue&&comparison.status==="changed";
  const display=row.state!=="active"?"inactive":highlight?"highlight":comparison.unchangedDays>=2?"compact":"standard";
  const purchaseBlocked=!complete||!!ineligibleReason||comparison.status==="incomparable";
  return {reminder,ineligibleReason,display,purchaseBlocked};
}

function applicableMinimum(rows){
  let currentMinor=null;
  const shops=new Set();
  for(const {entry,offer} of rows){
    if(entry.purchaseBlocked)continue;
    if(currentMinor===null||offer.priceMinor<currentMinor){
      currentMinor=offer.priceMinor;
      shops.clear();
    }
    if(offer.priceMinor===currentMinor)shops.add(offer.shopId);
  }
  return {currentMinor,shopIds:[...shops].sort((a,b)=>a-b)};
}

function compareAlternatives(row,now){
  if(!row.identified||row.ambiguous)return;
  const offers=now.rows.filter(other=>!other.entry.ineligibleReason&&other.basis===row.basis&&
    other.offer.shopId!==row.offer.shopId&&other.offer.priceMinor<row.offer.priceMinor&&
    (row.state==="expired_since_sample"||other.end!==null&&other.end>row.end));
  offers.sort((a,b)=>a.offer.priceMinor-b.offer.priceMinor||a.offer.shopId-b.offer.shopId);
  row.entry.alternative=offers.find(other=>!other.entry.purchaseBlocked)?.offer??null;
  // A lower price today can be observed even when the previous listing was
  // inactive. Keep it separate from eligible alternatives and buying advice.
  const lower=offers.find(other=>other.entry.reason==="previous_inactive");
  if(lower)row.entry.lowerObservation={shopId:lower.offer.shopId,priceMinor:lower.offer.priceMinor,
    reason:lower.entry.reason,purchaseBlocked:lower.entry.purchaseBlocked};
}

const rank=e=>e.reminder==="24h"?0:e.reminder==="48h"?1:e.display==="highlight"?2:
  e.display==="inactive"?5:e.display==="compact"?4:3;

/**
 * Each run supplies scope, status, startedAt, finishedAt, list, mapping,
 * ownership and prices (the original single or multi-batch result).
 * reportAt is required epoch milliseconds. The default view describes the
 * supplied attempt. Use view="official" for the first complete daily record.
 * No official record means no entries in that view. selected names the basis
 * of all counts and entries, while attempt always describes the supplied run.
 */
export function compareSnapshots(current,history=[],{reportAt,view="attempt"}={}){
  return compareSelected(current,reportAt,view,selectDays(current,history,reportAt,view));
}

// Internal adapter. The verified daily pair supplies all comparison prices.
// Other authenticated observations can only disqualify a conclusion.
export function comparePublishedSnapshots(current,official,previous,rounds,reportAt,view){
  const selection=selectDays(current,[previous,...rounds],reportAt,view,official);
  if(selection.conflict)return {status:"conflict"};
  if(!selection.baseline||!selection.selected?.complete)return {status:"unconfirmed"};
  return {status:"ok",report:compareSelected(current,reportAt,view,selection)};
}

// Internal projection of a selection made by selectDays.
export function compareSelected(current,reportAt,view,selection,withEvidence=false){
  const {today,attempt,mode,official,selected,dailyRecord,earlier,baseline,previous,consecutive,reportDate,exclusionHistory}=
    selection;
  const games=[],entries=[];
  const counts={games:0,channels:0,rawOffers:selected?.rawOffers??0,offers:0,changedGames:0,changedChannels:0,changed:0,unchanged:0,
    incomparable:0,compressed:0,expiring24:0,expiring48:0,priceDrops:0,newPromotions:0};
  for(const gameId of today?[...today.games.keys()].sort():[]){
    const game=today.games.get(gameId),prior=previous?.games.get(gameId);
    const now=indexGame(game,today.observed,reportAt);
    const then=prior?indexGame(prior,previous.observed,previous.observed):null;
    const ownership=today.owners.get(gameId)??"unknown",previousOwnership=previous?.owners.get(gameId)??null;
    const ownerChanged=previousOwnership!==null&&ownership!==previousOwnership;
    const changes=[];
    const daily=exclusionEvidence(dailyRecord,today.members,gameId);
    const evidence=earlier.map(run=>run===dailyRecord?daily:exclusionEvidence(run,today.members,gameId));
    const mappingLost=evidence.some(item=>item.reason==="mapping_changed");
    const past=exclusionEvidence(exclusionHistory,today.members,gameId);
    const {remapped,added}=previous?membershipChange(gameId,today.members,previous.members):{};
    if(remapped)changes.push("mapping_changed");
    if(mode==="adjacent"&&added&&!mappingLost)changes.push("new_game");
    if(ownerChanged)changes.push("ownership_changed");
    counts.channels+=now.allShops.size;
    const problem=disqualify(today,mode,reportDate,current.scope?.group,gameId,ownership)??past.reason;
    const changedShops=new Set();
    let older,atSample;
    for(const row of now.rows){
      // An offer expiring after sampling can still trigger a replacement.
      // Check it among the listings that were live when it was observed.
      if((evidence.length||then)&&!row.ambiguous&&(row.state==="active"||expiredFromSample(row))){
        const listings=row.state==="active"?now:(atSample??=indexGame(game,today.observed,today.observed));
        // Never pool offers across attempts. An exact match in one sparse
        // round cannot erase lost terms documented by a different round.
        if(mappingLost)row.exclusion="mapping_changed";
        else for(const {reference} of evidence){
          const reason=pastExclusion(row,listings,reference);
          if(reason)row.exclusion=reason;
          if(reason==="identity_unknown")break;
        }
        if(!row.exclusion&&then&&sharedTermGap(row,listings,then))row.exclusion="terms_unknown";
      }
      const comparison=compareRow(row,now,then,mode,ownerChanged,added);
      if(comparison.status==="unchanged"&&dailyRecord&&
        (dailyRecord.owners.get(gameId)!==ownership||!sameListing(row,daily.reference))){
        comparison.status="observed";
        comparison.reason="different_official_observation";
        comparison.unchangedDays=0;
      }
      if(comparison.status==="unchanged"){
        older??=consecutive.slice(1).map(run=>({
          game:run.games.has(gameId)?indexGame(run.games.get(gameId),run.observed,run.observed):null,
          ownership:run.owners.get(gameId)
        }));
        comparison.unchangedDays=streak(row,older,ownership);
      }
      const exclusion=problem??row.exclusion??(past.reference&&row.state==="active"&&!row.ambiguous?
        pastExclusion(row,now,past.reference):null);
      const displayInfo=presentation(row,comparison,exclusion,selected.complete);
      row.entry={gameId,offer:row.offer,discount:row.discount,state:row.state,urgency:row.urgency,
        ...displayInfo,alternative:null,...comparison};
      if(withEvidence)row.entry.ambiguous=!!row.ambiguous;
      entries.push(row.entry);
      const {display,reminder}=displayInfo;
      if(["changed","unchanged","incomparable"].includes(comparison.status))counts[comparison.status]++;
      if(comparison.status==="changed")changedShops.add(row.offer.shopId);
      if(display==="compact")counts.compressed++;
      if(reminder==="24h")counts.expiring24++;
      if(reminder==="48h")counts.expiring48++;
      if(comparison.labels.includes("price_drop"))counts.priceDrops++;
      if(comparison.labels.includes("new_promotion"))counts.newPromotions++;
    }
    const {observed,shopsChanged,eligibilityOnly}=lowest(now,then);
    if(shopsChanged)changes.push("lowest_shop_changed");
    games.push({gameId,observedStatus:game.status,issues:game.issues??[],ownership,previousOwnership,
      labels:changes,lowest:observed,applicableLowest:applicableMinimum(now.rows),
      ...(eligibilityOnly?{lowestEligibilityChanged:true}:{}),
      ...(game.quarantinedOffers?{quarantinedOffers:game.quarantinedOffers}:{})});
    // Decide every candidate's eligibility before choosing a replacement.
    for(const row of now.rows){
      const e=row.entry;
      if((e.reminder&&!e.purchaseBlocked)||(expiredFromSample(row)&&e.ineligibleReason==="expired_since_sample"))
        compareAlternatives(row,now);
    }
    if(changes.length||changedShops.size)counts.changedGames++;
    counts.changedChannels+=changedShops.size;
  }
  counts.games=games.length;
  counts.offers=entries.length;
  entries.sort((a,b)=>rank(a)-rank(b)||order(a.gameId,b.gameId)||a.offer.shopId-b.offer.shopId||
    order(evidenceKey(a.offer),evidenceKey(b.offer)));
  return {reportAt:new Date(reportAt).toISOString(),source:today?.prices?.source??null,
    market:today?.prices?.market??null,currency:today?.prices?.currency??null,
    view,mode,attempt,official,selected,baseline,counts,games,entries};
}
