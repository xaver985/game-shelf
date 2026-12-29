// Offline projections of the same selected observations used by the daily
// comparator. Never accept a caller-built comparison or copy its purchasing
// flags, applicable minimum, alternative or change counts into this result.
import {encodeSnapshot} from "./snapshot-codec.mjs";
import {compareSelected,discount} from "./snapshot-compare.mjs";
import {evidenceKey,selectAssessmentDays,selectDays} from "./snapshot-days.mjs";
import {age,retentionWindow} from "./snapshot-retention.mjs";
import {validateScope} from "./snapshot-validation.mjs";
import {assessOffer,costs,holding,indexChecks} from "./snapshot-checks.mjs";

function source(run){
  if(!run?.prices)return "unknown";
  const s=run.summary;
  if(run.prices.error)return "failed";
  if(!s.listComplete||!s.mappingComplete||!s.pricesComplete||s.gaps.includes("price_ids_mismatch"))
    return "partial";
  return "confirmed";
}

function coverage(game){
  switch(game?.status){
    case "no_offers":case "missing":case "request_failed":case "not_requested":return game.status;
    case "duplicate":return "conflict";
    case "invalid_row":case "incomplete":return "partial";
    case "inactive_only":case "no_discount":case "discounted":return "confirmed";
    default:return "unknown";
  }
}

// Explicit plan terms need a license and, for non-permanent offers, a
// renewal period and price. A bare seller deadline with neither field
// supplied remains independent of checkout and cross-day comparability.
function incompletePlan({license,renewal}){
  if(!license)return renewal!==null;
  return typeof renewal==="string"||license!=="permanent"&&renewal===null;
}

// Product-less single-listing matches are observations in the older view.
// A verified delta needs an edition, a SKU and stable platform/DRM IDs.
function basis(offer){
  if(offer.editionId===null||offer.productId===null&&offer.packageId===null)return "identity_unknown";
  const ids=list=>list?.every(v=>v.id!==null)&&new Set(list.map(v=>v.id)).size===list.length;
  if(!ids(offer.platforms))return "platform_unknown";
  if(!ids(offer.activation))return "activation_unknown";
  if(!offer.license||incompletePlan(offer))return "terms_unknown";
  return "confirmed";
}

// A retry is explicit in the old in-memory view. A stronger claim about
// that retry must also survive a simultaneous conflicting observation.
// Compare whole product sets on the same seller. Do not pool fields or
// allow an unrelated product or a reordered duplicate to choose the price.
function peerConflicts(peers){
  const product=(id,o)=>JSON.stringify([id,o.shopId,o.editionId,o.productId,o.packageId]);
  const conflicts=new Set();
  if(peers.length>1){
    const signatures=new Map();
    for(const run of peers){
      const groups=new Map();
      for(const {gameId,offers} of run.prices.games)for(const o of offers){
        const key=product(gameId,o);
        if(!groups.has(key))groups.set(key,new Set());
        groups.get(key).add(evidenceKey(o));
      }
      for(const [key,data] of groups){
        const signature=JSON.stringify([...data].sort());
        if(!signatures.has(key))signatures.set(key,{signature,count:0});
        const prior=signatures.get(key);
        if(signature!==prior.signature)conflicts.add(key);
        prior.count++;
      }
    }
    for(const [key,value] of signatures)if(value.count!==peers.length)conflicts.add(key);
  }
  return e=>conflicts.size>0&&conflicts.has(product(e.gameId,e.offer));
}

function quoteStatus(e,game,today,mode){
  if(mode==="stale"||mode==="failed"||today.summary.gaps.some(g=>["invalid_interval","cross_midnight"].includes(g)))
    return "stale";
  if(mode==="ambiguous_day"||e.ambiguous||e.discount==="conflict"||
    e.offer.regularMinor===0&&e.offer.priceMinor>0)return "conflict";
  if(Date.parse(e.offer.reportedAt)>today.end)return "unconfirmed";
  if(e.state!=="active")return e.state;
  if(e.offer.state!=="active")return "not_observed_active";
  if(game.coverage!=="confirmed")return game.coverage;
  return "confirmed";
}

function comparisonIssue(e,price,history,prior,game){
  if(price.status!=="confirmed")return price.status;
  if(price.basis!=="confirmed")return price.basis;
  if(history!=="confirmed")return "history_"+history;
  if(!prior)return "no_baseline";
  if(game.labels.includes("mapping_changed"))return "mapping_changed";
  if(e.match!=="product"||e.deltaMinor===null)
    return e.reason??(e.previous?"conditions_changed":"no_match");
  if(basis(e.previous)!=="confirmed"||e.previous.state!=="active"||discount(e.previous)==="conflict"||
    e.previous.regularMinor===0&&e.previous.priceMinor>0||Date.parse(e.previous.reportedAt)>prior.end)
    return "prior_unconfirmed";
  return null;
}

// A tie on the coarse status ("owned") can conceal different sources.
function observedHolding(day,id,peers){
  const value=holding(day,id);
  if(peers.some(run=>evidenceKey(run.ownership.evidence?.get(id))!==evidenceKey(value.evidence??undefined)))
    return {status:"conflict",evidence:null};
  return value;
}

// A newly observed app (or a real departure) must be attributable to
// this game in every tied observation and absent from every opposite
// library. Zero verified records prove absence even in a v1-only snapshot.
function steamTransition(id,positive,negative,libraries){
  if(!positive.length||!negative.length)return null;
  const others=negative.filter(r=>r.diagnostics.sources.library.records>0);
  if(!others.length)return true;
  const traces=others.map(r=>libraries?.get(r.ownership));
  const sources=positive.map(r=>libraries?.get(r.ownership)?.byGame.get(id));
  if(traces.some(t=>!t)||sources.some(apps=>!apps))return null;
  const candidates=[...sources[0]].filter(app=>sources.every(apps=>apps.has(app)));
  if(!candidates.length)return null;
  if(candidates.some(app=>traces.every(t=>!t.apps.has(app))))return true;
  // A persistent app can change catalogue targets without changing hands.
  // If a tied observation allows a real movement, certainty is lost.
  if(others.length!==negative.length)return null;
  for(const apps of sources)for(const app of apps)
    if(traces.some(t=>!t.apps.has(app)))return null;
  return false;
}

// A wishlist lookup identifies a tracked game, never the source of a
// holding. Keep the existing game-level transition and peer checks. Only
// library evidence can attribute a Steam movement to a particular app.
function holdingChange(id,labels,current,previous,{priorPeers,libraries},peers){
  if(!labels?.includes("ownership_changed")||!current.evidence||current.status==="unknown")return {};
  const prior=observedHolding(previous,id,priorPeers);
  if(!prior.evidence||prior.status==="unknown")return {};
  const a=current.evidence,b=prior.evidence;
  const copies=a.unredeemedCopies!==null&&b.unredeemedCopies!==null&&
    (a.unredeemedCopies>0)!==(b.unredeemedCopies>0);
  const direct=a.inCollection!==b.inCollection||a.subscription!==b.subscription||copies;
  let steam=false;
  if((a.inSteam===true)!==(b.inSteam===true))
    steam=a.inSteam?steamTransition(id,peers,priorPeers,libraries):steamTransition(id,priorPeers,peers,libraries);
  // Independent evidence and an untraceable legacy library can coexist.
  return {ownershipChanged:direct||steam===true,libraryUnknown:steam===null};
}

function project(current,reportAt,view,selection,runs,history,checks,application){
  const legacy=compareSelected(current,reportAt,view,selection,true);
  const {today,selected,previous,baseline,mode,official,attempt,earlier,reportDate}=selection;
  const sourceCoverage=source(today);
  const games=[],byId=new Map();
  // Include price failures that have membership but no price table.
  const ids=new Set([...(today?.members.expected??[]),...(today?.games.keys()??[])]);
  const peers=runs.filter(r=>r.prices&&r.prices.observedAt===selected?.observedAt&&r.finishedAt===selected.finishedAt);
  const conflicted=peerConflicts(peers);
  const newer=runs.some(r=>r!==current&&r.finishedAt>selected?.finishedAt&&
    (application||r.prices&&r.prices.observedAt>=selected.observedAt))||attempt.finishedAt>selected?.finishedAt;
  const old=new Map(legacy.games.map(g=>[g.gameId,g]));
  for(const gameId of [...ids].sort()){
    const game=today.games.get(gameId),prior=previous?.games.get(gameId);
    const ownership=observedHolding(today,gameId,peers);
    const row={gameId,coverage:coverage(game),previousCoverage:coverage(prior),ownership,
      issues:game?.issues??[],offers:0,confirmedListings:0};
    if(application?.archive&&mode==="adjacent"&&history==="confirmed")
      Object.assign(row,holdingChange(gameId,old.get(gameId)?.labels,ownership,previous,application,peers));
    games.push(row);
    byId.set(gameId,row);
  }
  const counts={games:games.length,offers:legacy.entries.length,comparable:0,priceDrops:0,
    expiring24:0,expiring48:0,eligible:0,blocked:0,unknown:0};
  const entries=legacy.entries.map(e=>{
    const {gameId,offer,state,urgency}=e;
    const game=byId.get(gameId),original=old.get(gameId);
    const records=checks(today,gameId,offer,reportAt);
    const price={status:conflicted(e)?"conflict":quoteStatus(e,game,today,mode),basis:basis(offer),
      listedMinor:offer.priceMinor,regularMinor:offer.regularMinor,discount:e.discount,
      checkout:costs(records,offer.priceMinor),previousListedMinor:null,deltaMinor:null,
      previousTotalMinor:null,totalDeltaMinor:null,change:null};
    const issues=[];
    const gap=["terms_unknown","identity_unknown","mapping_changed"].find(k=>
      e.reason===k||e.ineligibleReason===k||original.labels.includes(k));
    if(gap)price.basis=gap;
    if(!selected.complete||sourceCoverage!=="confirmed")issues.push("incomplete");
    if(mode==="stale")issues.push("stale");
    if(history!=="confirmed")issues.push("history_"+history);
    if(newer)issues.push("later_attempt");
    if(earlier.some(run=>["owned","subscription","unredeemed"].includes(run.owners.get(gameId))))
      issues.push("earlier_holding");
    const reason=comparisonIssue(e,price,history,previous,original)??
      (application?.priorGaps.has(e.previous)?"prior_unconfirmed":null);
    if(reason)price.comparison=reason;
    else{
      counts.comparable++;
      price.comparison=mode;
      price.previousListedMinor=e.previous.priceMinor;
      price.deltaMinor=e.deltaMinor;
      price.change=e.deltaMinor===0?"same":mode==="gap"?
        (e.deltaMinor<0?"observed_lower":"observed_higher"):(e.deltaMinor<0?"drop":"rise");
      if(price.change==="drop")counts.priceDrops++;
      const prior=costs(checks(previous,gameId,e.previous,previous.observed),e.previous.priceMinor);
      price.previousTotalMinor=prior.totalMinor;
      if(prior.totalMinor!==null&&price.checkout.totalMinor!==null)
        price.totalDeltaMinor=price.checkout.totalMinor-prior.totalMinor;
    }
    game.offers++;
    if(price.status==="confirmed")game.confirmedListings++;
    const decision=assessOffer(e,game.ownership,records,price,issues);
    counts[decision.eligibility.status]++;
    // A seller deadline is independent of both a price drop and checkout.
    // Preserve the comparator's per-offer vetoes; a sparse cold quote cannot
    // vouch for terms in an unregistered round.
    const contradictory=decision.ownership.relation==="conflict"||
      Object.values(decision.eligibility.conditions).includes("conflict");
    const reminder=!contradictory&&!incompletePlan(offer)&&price.status==="confirmed"&&
      game.ownership.status==="not_found"&&decision.eligibility.status!=="blocked"&&!gap&&
      (history==="confirmed"||!application&&price.basis==="confirmed")?e.reminder:null;
    if(reminder)counts[reminder==="24h"?"expiring24":"expiring48"]++;
    const result={gameId,offer,state,urgency,reminder,price,...decision};
    if(application?.archive){
      // Only carry comparator labels across the stronger evidence gates.
      const known=history==="confirmed"&&price.status==="confirmed"&&price.basis==="confirmed"&&!gap;
      result.labels=known&&(price.deltaMinor!==null||e.status==="changed"&&!e.previous)?
        [...e.labels]:[];
      if(known&&mode==="adjacent"&&e.status==="changed"&&e.previous&&e.deltaMinor===null)
        result.labels=e.labels.filter(label=>label.endsWith("_changed"));
      // Quote comparisons may short-circuit on missing or changed terms.
      // Only the independently verified game observation supplies this label.
      result.labels=result.labels.filter(label=>label!=="ownership_changed");
      if(state==="active"&&game.ownershipChanged)result.labels.push("ownership_changed");
      if(known&&mode==="adjacent"&&original.labels.includes("lowest_shop_changed")&&
        original.lowest.shopIds.includes(offer.shopId)&&original.lowest.currentMinor===offer.priceMinor&&
        !application.priorGaps.has(e.previous))
        result.labels.push("lowest_shop_changed");
      if(reminder&&e.alternative)result.alternative={shopId:e.alternative.shopId,priceMinor:e.alternative.priceMinor};
    }
    return result;
  });
  return {status:"ok",report:{reportAt:legacy.reportAt,reportDate,view,mode,attempt,official,selected,baseline,
    source:"itad",market:"CN",currency:"CNY",sourceCoverage,historyCoverage:history,games,entries,counts}};
}

// Independent scope and explicit closed-set attestation are required for
// stronger claims. The input is the collector's version-1 object, including
// maps and diagnostics. The codec rechecks every counter and evidence field.
export function assessSnapshots(current,history=[],options={}){
  try{
    const {scope,reportAt,view="attempt",historyCoverage="unknown",checks=[]}=options;
    validateScope(scope);
    const window=retentionWindow(reportAt);
    if(!window||!Array.isArray(history)||!Array.isArray(checks)||
      !["unknown","partial","confirmed"].includes(historyCoverage))return {status:"invalid"};
    if(current?.scope?.account!==scope.account)return {status:"account_changed"};
    encodeSnapshot(current);
    if(evidenceKey(scope)!==evidenceKey(current.scope))return {status:"invalid"};
    const local=history.filter(run=>{
      if(!run?.scope?.account)throw Error("Missing history scope");
      return run.scope.account===scope.account;
    });
    for(const run of local)encodeSnapshot(run);
    const selected=selectAssessmentDays(current,local,reportAt,view);
    const {baseline,conflictedDates,incompleteDates,mode}=selected;
    let confidence=historyCoverage;
    if(mode==="ambiguous_day"||conflictedDates.some(date=>!baseline||date>=baseline.date))confidence="conflict";
    else if(baseline&&age(baseline.date,window)!=="retained")confidence="expired";
    else if(mode==="no_complete_baseline"||mode==="no_official"||
      incompleteDates.some(date=>date<window.today&&(!baseline||date>baseline.date)))confidence="partial";
    return project(current,reportAt,view,selected,[current,...local],confidence,indexChecks(checks,scope));
  }catch{return {status:"invalid"};}
}

// Called only after the history reader has pinned both dates, walked the
// whole registration and authenticated the stored packages. Version 1 has
// no proof of completeness for pre-registration packages.
export function assessPublishedSnapshots(current,official,previous,rounds,reportAt,view){
  const selection=selectDays(current,[previous,...rounds],reportAt,view,official);
  if(selection.conflict)return {status:"conflict"};
  if(!selection.baseline||!selection.selected?.complete)return {status:"unconfirmed"};
  return project(current,reportAt,view,selection,rounds,"unknown",()=>[]);
}

// Internal to the two-day application reader. Both sets were completely
// walked, with their publications pinned independently of capture order.
// A validated failed attempt is evidence of what was tried. It cannot
// elect a daily winner or replace either authenticated price.
export function assessApplicationSnapshots(current,official,previous,rounds,reportAt,view,
  {coverage,checks,baseline,archive=false,libraries}){
  const selection=selectAssessmentDays(current,[previous,...rounds],reportAt,view,official);
  if(selection.conflict)return {status:"conflict"};
  if(!selection.baseline||!selection.selected?.complete)return {status:"unconfirmed"};

  // Re-evaluate the prior winner at its own time. An earlier loss of
  // identity or renewal detail there invalidates just that comparison.
  const then=Date.parse(previous.finishedAt);
  const prior=selectAssessmentDays(previous,baseline,then,"official",previous);
  if(prior.conflict)return {status:"conflict"};
  const priorGaps=new Set();
  const priorPeers=baseline.filter(r=>r.finishedAt===previous.finishedAt&&
    r.prices?.observedAt===previous.prices.observedAt);
  const peers=peerConflicts(priorPeers);
  for(const row of compareSelected(previous,then,"official",prior,true).entries){
    if(peers(row)||row.ambiguous||["terms_unknown","identity_unknown","mapping_changed"].includes(row.reason))
      priorGaps.add(row.offer);
  }
  const claims=coverage==="confirmed"?indexChecks(checks,current.scope):()=>[];
  return project(current,reportAt,view,selection,rounds,coverage,claims,{priorGaps,archive,priorPeers,libraries});
}

// Without a previous publication keep observed prices and independent
// deadline evidence, never invent a previous price or a new promotion.
export function assessArchive(target,prior,selected,at,view,checks){
  const current=selected.run,rounds=target.rounds.map(r=>r.run);
  const coverage=target.coverage==="confirmed"&&(!prior||prior.coverage==="confirmed")?
    "confirmed":"unknown";
  if(prior&&selected.candidate)
    return assessApplicationSnapshots(current,target.run,prior.run,rounds,at,view,
      {coverage,checks,baseline:prior.rounds.map(r=>r.run),archive:true,libraries:target.libraries});
  const selection=selectAssessmentDays(current,rounds,at,view,target.run??undefined);
  if(selection.conflict)return {status:"conflict"};
  const confidence=selected.candidate?coverage:"partial";
  const claims=confidence==="confirmed"?indexChecks(checks,current.scope):()=>[];
  return project(current,at,view,selection,rounds,confidence,claims,{priorGaps:new Set(),archive:true});
}
