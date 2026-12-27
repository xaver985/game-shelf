import {check,timestamp,uuid,validCut} from "./values.mjs";

const calendar=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
const day=ms=>Number.isFinite(ms)?calendar.format(ms):null;
const ordinal=date=>Date.parse(date+"T00:00:00Z")/86400000;
const scopeFields=["account","source","market","currency","group","version"];
const sameScope=(a,b)=>scopeFields.every(key=>a[key]===b?.[key]);
const present=value=>typeof value==="string"&&value.trim().length>0;
const knownOwners=new Set(["unowned","owned","unredeemed","subscription"]);
const money=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>Number.isSafeInteger(n)&&n>0;
const nullableText=v=>v===null||present(v);
const identity=v=>nullableText(v)||positive(v);
const validLabels=v=>v===null||Array.isArray(v)&&v.length>0&&v.every(item=>
  item?.id===null?present(item.name):positive(item?.id)&&nullableText(item.name));

// The normalizer emits explicit nulls. A missing field in a stored object
// cannot stand in for an unknown identity, or for a removed voucher.
function validOffer(o,observed){
  if(!positive(o?.shopId)||!money(o.priceMinor)||!validCut(o.discountPercent)||
    !(o.regularMinor===null||money(o.regularMinor)))return false;
  const {renewal,startsAt,expiresAt}=o;
  const start=startsAt===null?-Infinity:timestamp(startsAt),end=expiresAt===null?Infinity:timestamp(expiresAt);
  return start<end&&o.state===(end<=observed?"expired":start>observed?"upcoming":"active")&&
    (o.reportedAt===null||Number.isFinite(timestamp(o.reportedAt)))&&
    [o.editionId,o.productId,o.packageId].every(identity)&&validLabels(o.activation)&&validLabels(o.platforms)&&
    nullableText(o.license)&&nullableText(o.voucher)&&
    (nullableText(renewal)||present(renewal?.period)&&money(renewal.priceMinor));
}

// Canonicalize object keys, including nested terms, without sorting arrays or
// modifying the evidence. The same key is used for ties and display dedup.
export function evidenceKey(value){
  return JSON.stringify(value,(_,v)=>v&&typeof v==="object"&&!Array.isArray(v)?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
}

// Missing rows are local gaps only if every counter and batch agrees with
// the explicit placeholders produced by normalizeOfferBatch.
function consistentCoverage(c,n,offers,missing){
  return c?.requestedGames===n&&c.receivedGames===n-missing&&c.returnedRows===n-missing&&c.validOffers===offers&&
    c.invalidOffers===0&&c.invalidRows===0&&c.missingGames===missing&&c.unexpectedRows===0&&c.duplicateRows===0&&
    !c.failedGames&&!c.skippedGames&&!c.crossBatchDuplicates;
}

function consistentPrices(prices,games,offers,missing){
  if(!Array.isArray(prices?.games)||prices.error||!consistentCoverage(prices.coverage,games.size,offers,missing))return false;
  const {scope,coverage,batches}=prices;
  const complete=missing===0;
  if(scope===undefined)return prices.complete===complete&&batches===undefined&&prices.pricesComplete===undefined;
  if(scope!=="prices"||prices.pricesComplete!==complete||coverage.crossBatchDuplicates!==0||
    coverage.failedGames!==0||coverage.skippedGames!==0||!Array.isArray(batches))return false;
  // collectPriceBatches partitions the sorted UUIDs in groups of 200. Do not
  // trust a matching grand total when two batches have offsetting errors.
  const size=200,ids=[...games.keys()].sort(),seen=new Set();
  if(batches.length!==Math.ceil(ids.length/size))return false;
  for(const batch of batches){
    const i=batch?.index;
    if(!Number.isInteger(i)||i<0||i>=batches.length||seen.has(i)||
      batch.error||batch.quarantined!==0)return false;
    seen.add(i);
    const part=ids.slice(i*size,(i+1)*size);
    let count=0,absent=0;
    for(const id of part){
      const game=games.get(id);
      count+=game.offers.length;
      if(game.status==="missing")absent++;
    }
    if(batch.status!==(absent?"incomplete":"complete")||batch.requestedGames!==part.length||
      !consistentCoverage(batch.coverage,part.length,count,absent))return false;
  }
  return true;
}

// The caller supplies both lists independently of the lookup result. A missing
// key, an explicit null and a malformed UUID all leave a gap in price coverage.
function membership(list,mapping){
  const apps=new Set(Array.isArray(list?.appIds)?list.appIds:[]);
  const direct=new Set(),byApp=new Map(),byGame=new Map();
  let valid=Array.isArray(list?.appIds)&&Array.isArray(list?.gameIds);
  for(const id of Array.isArray(list?.gameIds)?list.gameIds:[]){
    if(uuid(id))direct.add(id.toLowerCase());
    else valid=false;
  }
  const expected=new Set(direct);
  const counts={requested:apps.size,mapped:0,missing:0,unmapped:0,invalid:0};
  for(const app of apps){
    if(!Number.isSafeInteger(app)||app<=0){valid=false;continue;}
    if(!(mapping instanceof Map)||!mapping.has(app)){counts.missing++;continue;}
    const id=mapping.get(app);
    if(uuid(id)){
      counts.mapped++;
      const game=id.toLowerCase();
      expected.add(game);
      byApp.set(app,game);
      if(!byGame.has(game))byGame.set(game,[]);
      byGame.get(game).push(app);
    }else if(id===null)counts.unmapped++;
    else counts.invalid++;
  }
  const listComplete=valid&&list.complete===true;
  const mappingComplete=valid&&counts.requested===counts.mapped;
  return {expected,listComplete,mappingComplete,counts,direct,byApp,byGame};
}

function observedStatus(offers){
  if(!offers.length)return "no_offers";
  let status="inactive_only";
  for(const offer of offers){
    if(offer.state!=="active")continue;
    if(offer.discountPercent>0)return "discounted";
    status="no_discount";
  }
  return status;
}

// A run wraps either normalizeOfferBatch() or collectPriceBatches(). Neither
// response alone proves that all wishlist pages, mappings and copies were read.
function inspect(run,at){
  const {scope,prices,list,mapping,ownership}=run;
  const start=timestamp(run.startedAt),end=timestamp(run.finishedAt);
  const observed=timestamp(prices?.observedAt),date=day(observed)??day(start);
  const gaps=[];
  const matches=present(scope?.account)&&present(scope.source)&&["paid","giveaway"].includes(scope.group)&&
    Number.isSafeInteger(scope.version)&&scope.version>0&&scope.market==="CN"&&scope.currency==="CNY"&&
    (!prices||["source","market","currency"].every(k=>scope[k]===prices[k]));
  if(!matches)gaps.push("scope_mismatch");
  if(run.status==="complete"&&!(start<=observed&&observed<=end&&end<=at))gaps.push("invalid_interval");
  if(day(start)&&day(end)&&day(start)!==day(end))gaps.push("cross_midnight");
  if(run.status!=="complete")gaps.push("run_not_complete");

  const members=membership(list,mapping);
  const {expected,listComplete,mappingComplete,counts}=members;
  if(!listComplete)gaps.push(list?.complete===false?"missing_pages":"list_unknown");
  if(!mappingComplete)gaps.push("mapping_incomplete");
  const owners=new Map();
  for(const id of expected){
    const value=ownership?.byGame instanceof Map?ownership.byGame.get(id):null;
    owners.set(id,knownOwners.has(value)?value:"unknown");
  }
  const ownershipSourceComplete=ownership?.complete===true;
  const ownershipComplete=ownershipSourceComplete&&![...owners.values()].includes("unknown");
  if(!ownershipComplete)gaps.push("ownership_unknown");

  const games=new Map();
  let valid=true,offers=0,missing=0;
  for(const game of Array.isArray(prices?.games)?prices.games:[]){
    if(!uuid(game?.gameId)||!Array.isArray(game.offers)){valid=false;continue;}
    const id=game.gameId.toLowerCase(),prior=games.get(id);
    const usable=[],quarantinedOffers=[];
    for(const offer of game.offers){
      if(validOffer(offer,observed))usable.push(offer);
      else quarantinedOffers.push(offer);
    }
    if(prior||quarantinedOffers.length){
      valid=false;
      const issues=[prior,game].flatMap(g=>Array.isArray(g?.issues)?g.issues:[]);
      if(prior)issues.push("duplicate_snapshot_game");
      if(quarantinedOffers.length)issues.push("invalid_snapshot_offer");
      games.set(id,{...game,offers:[...(prior?.offers??[]),...usable],status:"incomplete",issues,
        quarantinedOffers:[...(prior?.quarantinedOffers??[]),...quarantinedOffers]});
    }else{
      if(game.status==="missing"&&!usable.length)missing++;
      else if(game.status!==observedStatus(usable))valid=false;
      if(game.issues!==undefined&&(!Array.isArray(game.issues)||game.issues.length))valid=false;
      games.set(id,game);
    }
    offers+=game.offers.length;
  }
  const pricesConsistent=valid&&consistentPrices(prices,games,offers,missing);
  const pricesComplete=pricesConsistent&&missing===0;
  if(!pricesComplete)gaps.push("prices_incomplete");
  if(games.size!==expected.size||[...expected].some(id=>!games.has(id)))gaps.push("price_ids_mismatch");
  const complete=gaps.length===0;
  const state=!matches?"scope_mismatch":run.status==="failed"?"failed":run.status==="running"?"running":
    !complete?"incomplete":expected.size?"complete":"empty";
  const summary={date,startedAt:run.startedAt??null,observedAt:prices?.observedAt??null,finishedAt:run.finishedAt??null,
    state,complete,gaps,listComplete,mappingComplete,mapping:counts,ownershipComplete,pricesComplete,
    expectedGames:expected.size,priceGames:games.size,rawOffers:offers};
  return {summary,games,owners,ownership,members,observed,end,prices,pricesConsistent,ownershipSourceComplete};
}

// Only needed on an exact timestamp tie. Conflicting records with no ordering
// evidence must not make history depend on the input array's order.
function identical(a,b){
  if(a.games.size!==b.games.size)return false;
  const {direct,byApp}=a.members;
  if(direct.size!==b.members.direct.size||[...direct].some(id=>!b.members.direct.has(id))||
    byApp.size!==b.members.byApp.size||[...byApp].some(([app,id])=>b.members.byApp.get(app)!==id))return false;
  for(const [id,game] of a.games){
    const other=b.games.get(id);
    if(other?.status!==game.status||a.owners.get(id)!==b.owners.get(id))return false;
    const offers=g=>new Set(g.offers.map(evidenceKey));
    const left=offers(game),right=offers(other);
    if(left.size!==right.size||[...left].some(k=>!right.has(k)))return false;
  }
  return true;
}

function record(byDate,run){
  const key=run.summary.date,old=byDate.get(key);
  if(!old||run.end<old.end||run.end===old.end&&run.observed<old.observed)byDate.set(key,run);
  else if(run.end===old.end&&run.observed===old.observed&&!identical(run,old))old.conflict=true;
}

// Keep the earliest completed observation for each Beijing day. Later attempts
// can be inspected but cannot extend a streak or replace an official record.
export function selectDays(current,history,reportAt,view="attempt",publication){
  return select(current,history,reportAt,view,{publication});
}

// The assessment entry points already verified every collector object
// with the codec, including the membership, per-game ownership and pricing
// batch counters of incomplete attempts. Keep those out of daily elections.
export function selectAssessmentDays(current,history,reportAt,view,publication){
  return select(current,history,reportAt,view,{publication,partialVetoes:true});
}

function select(current,history,reportAt,view,{publication,partialVetoes=false}){
  check(Number.isSafeInteger(reportAt)&&Number.isFinite(new Date(reportAt).getTime()),"Invalid report time");
  check(current&&Array.isArray(history),"Invalid snapshots");
  check(view==="attempt"||view==="official","Invalid snapshot view");
  const supplied=inspect(current,reportAt),attempt=supplied.summary,byDate=new Map();
  const date=day(reportAt),number=ordinal(date),samples=new Map();
  // Keep the whole observation, including its own mapping and observation
  // time. A timestamp collision cannot be resolved by registration order.
  function remember(run){
    if(run.summary.date!==date)return;
    const k=run.observed+"/"+run.end,group=samples.get(k);
    if(!group)samples.set(k,[run]);
    else if(!group.some(other=>identical(other,run)))group.push(run);
  }
  const incompleteDates=[],partial=[];
  function retainPartial(run){
    const {summary,observed,end}=run;
    // A failed price request can follow a fully verified ownership scan.
    // Require an ordered observation on this Beijing day even in that case.
    if(partialVetoes&&summary.date===date&&summary.listComplete&&run.ownershipSourceComplete&&
      !summary.gaps.includes("cross_midnight")&&timestamp(summary.startedAt)<=observed&&
      observed<=end&&end<=reportAt)partial.push(run);
  }
  if(!attempt.complete)retainPartial(supplied);
  let differentScope=false,incomplete=false;
  for(const prior of history){
    if(!current.scope||!sameScope(current.scope,prior?.scope)){differentScope=true;continue;}
    const run=inspect(prior,reportAt);
    if(!run.summary.complete){
      incomplete=true;
      incompleteDates.push(run.summary.date);
      retainPartial(run);
      continue;
    }
    if(publication===undefined||run.summary.date!==date)record(byDate,run);
    remember(run);
  }
  if(attempt.complete&&attempt.date===date){
    if(publication===undefined)record(byDate,supplied);
    remember(supplied);
  }
  let first=byDate.get(date);
  if(publication!==undefined){
    // Cold reads have an authoritative winner. A later registration with
    // earlier timestamps cannot replace it, even for streak calculations.
    check(sameScope(current.scope,publication.scope),"Invalid publication scope");
    first=current===publication?supplied:inspect(publication,reportAt);
    check(first.summary.complete&&first.summary.date===date,"Invalid publication");
    remember(first);
  }
  const official=first?.conflict?null:first??null;
  const today=view==="official"?official:supplied;
  const selected=today?.summary??null;
  const earlier=[];
  let conflict=false;
  if(today&&selected.date===date){
    const earlierThanTarget=run=>run.observed<today.observed&&run.end<today.end;
    // These observations may only veto by game ID or by matching listing.
    // Keep ties separate: a sparse peer cannot erase another peer's terms.
    // They cannot create a whole-day conflict or participate in a streak.
    for(const run of partial)if(earlierThanTarget(run))earlier.push(run);
    for(const group of samples.values()){
      const [run]=group;
      const before=earlierThanTarget(run);
      // A caller-supplied retry is explicit. A simultaneous peer is not
      // earlier evidence. A cold selection must resolve the target itself.
      const tied=run.observed===today.observed&&run.end===today.end;
      if(group.length>1&&(before||publication!==undefined&&tied))conflict=true;
      // A partial retry can still show a verified deadline. Keep each
      // earlier observation as a separate veto even when prices or terms
      // conflict. Never pick one variant or combine fields across them.
      if(before)for(const sample of group)earlier.push(sample);
    }
  }
  if(conflict&&selected.complete)earlier.length=0;
  byDate.delete(date);
  const conflictedDates=[...byDate.values()].filter(run=>run.conflict).map(run=>run.summary.date);
  const days=[...byDate.values()].filter(run=>!run.conflict).sort((a,b)=>b.end-a.end);
  if(days.length<byDate.size)incomplete=true;
  const previous=days[0];
  const distance=previous?number-ordinal(previous.summary.date):null;
  const mode=!selected?(first?.conflict?"ambiguous_day":"no_official"):
    !selected.complete?selected.state:selected.date!==date?"stale":conflict||first?.conflict?"ambiguous_day":!previous?
    (incomplete?"no_complete_baseline":differentScope?"scope_mismatch":"first"):distance===1?"adjacent":"gap";
  const compare=mode==="adjacent"||mode==="gap";
  const baseline=compare?{date:previous.summary.date,observedAt:previous.summary.observedAt,daysApart:distance}:null;
  const consecutive=[];
  for(const run of days){
    if(number-ordinal(run.summary.date)!==consecutive.length+1)break;
    consecutive.push(run);
  }
  // The first completed record governs streaks even if sampled later.
  // Only a strictly earlier sample and finish may disqualify an offer.
  const dailyRecord=official&&today!==official&&attempt.date===date?official:null;
  const firstRun=dailyRecord&&dailyRecord.observed<today.observed&&dailyRecord.end<today.end?dailyRecord:null;
  return {today,attempt,mode,selected,official:official?.summary??null,baseline,reportDate:date,dailyRecord,firstRun,
    earlier,conflict,conflictedDates,incompleteDates,
    // A partial attempt may use a verified past listing to rule out an
    // expiry alert. It still has no comparison baseline.
    exclusionHistory:mode==="incomplete"&&view==="attempt"?previous:null,
    previous:compare?previous:null,consecutive};
}
