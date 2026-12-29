// Projection only. No session mutations, network transport or account IDs
// cross this boundary. The host supplies the clock and the active scope.
import {archiveQuery} from "./snapshot-history-compare.mjs";
import {assessArchive} from "./snapshot-assessment.mjs";
import {listingSample,observeListings} from "./snapshot-listings.mjs";
import {selectDays} from "./snapshot-days.mjs";
import {age,retentionWindow} from "./snapshot-retention.mjs";
import {HistoryError} from "./snapshot-tools.mjs";

const iso=ms=>new Date(ms).toISOString();
const encode=new TextEncoder();
const lifetime=15*60000;
const maxBytes=120*1024; // reserve room for the RPC id and performance counters
const restart="History page expired or changed. Discard earlier pages and restart without a cursor.";
const messages={
  disabled:"This scope is not collected. Only paid ITAD CN history is available.",
  missing:"No official snapshot for this date. Missing evidence cannot establish a price or the absence of deals.",
  expired:"Outside the retained window of 30 Beijing dates including today.",
  running:"Collection is in progress. No official record is available yet.",
  partial:"Incomplete evidence. Missing prices are unknown. Do not use this attempt as a daily baseline.",
  failed:"The attempt failed. Check its source coverage. No complete daily result was established.",
  empty:"The complete collection identified no games in this scope.",
  conflict:"Conflicting evidence. No comparison or purchase decision is available.",
  unknown:"The history could not be confirmed. Retry later.",
  complete:"Stored observations only. Verify current price, terms and eligibility before purchase."
};

async function mac(key,value){
  const bytes=encode.encode(JSON.stringify(["gameshelf/archive/v1",...value]));
  const signature=await crypto.subtle.sign("HMAC",key,bytes);
  return Array.from(new Uint8Array(signature),n=>n.toString(16).padStart(2,"0")).join("");
}

// Partition requested IDs at observation time, separately from row counts
// and purchase eligibility. Never mutate a verified price table.
function observationPrices(prices){
  if(!prices)return null;
  const counts={activeQuoteGames:0,inactiveOnlyGames:0,noOfferGames:0,unknownGames:0};
  for(const game of prices.games){
    switch(game.status){
      case "discounted":case "no_discount":counts.activeQuoteGames++;break;
      case "inactive_only":counts.inactiveOnlyGames++;break;
      case "no_offers":counts.noOfferGames++;break;
      default:counts.unknownGames++;
    }
  }
  return {...prices.coverage,...counts};
}

// Only registered, authenticated observations of this date and revision.
// Repeated omissions are still unknown. A failed request or an ID outside
// a round's list cannot count as another omission.
function repeatedMissing({recent,rounds}){
  // The archive also walks a verified legacy winner without a sequence.
  // It still counts towards attempts, but cannot supply a registration.
  const registered=rounds.filter(r=>Number.isSafeInteger(r.sequence)&&r.sequence>0);
  if(registered.length<2||!registered.includes(recent))return;
  const {prices}=recent.run;
  if(prices.error&&!prices.batches.some(b=>b.coverage))return;
  const missing=games=>new Set(games?.filter(g=>g.status==="missing").map(g=>g.gameId));
  const common=missing(prices.games);
  for(const row of registered){
    if(!common.size)break;
    if(row===recent)continue;
    const ids=missing(row.run.prices?.games);
    for(const id of common)if(!ids.has(id))common.delete(id);
  }
  return common;
}

function observation(row,snapshotId,at){
  if(!row)return null;
  const {run,candidate}=row,{attempt}=selectDays(run,[],at);
  const {sources={},mapping,error,failedSource}=run.diagnostics;
  const names=["wishlist","library","waitlist","collection","copies"];
  const stats=Object.fromEntries(names.map(name=>[name,sources[name]??null]));
  const status=candidate?attempt.state:run.status==="failed"?"failed":"partial";
  return {snapshotId,status,complete:candidate,startedAt:run.startedAt,
    observedAt:attempt.observedAt,finishedAt:run.finishedAt,gaps:attempt.gaps,
    sources:stats,mapping:mapping??null,prices:observationPrices(run.prices),
    expectedGames:attempt.listComplete?attempt.expectedGames:null,priceGames:run.prices?attempt.priceGames:null,
    rawOffers:run.prices?attempt.rawOffers:null,failedSource:failedSource??error?.stage??null,failure:error?.code??null};
}

function response(query,status){
  const {name,scope,date,issued,view}=query;
  const base={status,message:messages[status],enabled:scope==="paid",date,scope,market:"CN",currency:"CNY",
    timeZone:"Asia/Shanghai",source:"itad",notCovered:["steam_store_direct","gog_direct","epic"],
    readAt:iso(issued),sourceCoverage:"unknown",historyCoverage:status==="conflict"?"conflict":"unknown",
    attempts:null,official:null,latestAttempt:null};
  if(name==="snapshot_status")return {...base,schedule:null};
  return {...base,view,snapshotId:null,baselineDate:null,baselineSnapshotId:null,daysApart:null,
    mode:"unavailable",comparisonAt:null,counts:null,items:[],nextCursor:null};
}

function setStatus(base,status){
  base.status=status;
  base.message=messages[status];
  if(status==="conflict"){
    base.historyCoverage="conflict";
    // Assessment may discover a conflict after the initial date check.
    delete base.latestAttempt?.prices?.missingInEveryRegisteredAttempt;
  }
  if(["complete","empty"].includes(status))base.sourceCoverage="confirmed";
  if(["partial","failed"].includes(status))base.sourceCoverage=status;
  return base;
}

// The archived edition and seller remain visible even when eligibility is
// unknown. An item with no quote always has null offer and null price.
function rows(run,report,changes,historical,repeated){
  const games=new Map(report.games.map(g=>[g.gameId,g]));
  const items=[],changedGames=new Set();
  const counts={...report.counts,changed:0,changedGames:0,unchanged:0,samePrice:0,
    incomparable:0,newPromotions:0,noOffers:0,unmapped:0,items:0};
  function gameFields(game){
    const {gameId,coverage,issues,ownership}=game;
    const membership=run.list.byGame?.get(gameId);
    return {gameId,steamAppIds:membership?.appIds??[],onWaitlist:membership?.waitlist===true,
      coverage,gameStatus:statuses.get(gameId)??"unknown",holding:ownership,
      issues:coverage==="missing"&&repeated?.has(gameId)?[...issues,"missing_in_every_registered_attempt"]:issues};
  }
  const statuses=new Map(run.prices?.games.map(g=>[g.gameId,g.status]));
  for(const e of report.entries){
    const {gameId,price,offer,state,ownership,eligibility,purchaseBlocked}=e;
    const labels=e.labels;
    const reminder=historical?null:e.reminder;
    const changed=labels.length>0;
    if(price.deltaMinor===null)counts.incomparable++;
    if(price.deltaMinor===0)counts.samePrice++;
    if(changed){
      counts.changed++;
      changedGames.add(gameId);
      if(labels.includes("new_promotion"))counts.newPromotions++;
    }else if(price.deltaMinor===0&&report.mode==="adjacent")counts.unchanged++;
    if(changes&&(state!=="active"||report.baseline&&!changed&&!reminder))continue;
    items.push({...gameFields(games.get(gameId)),offer,state,price,ownership,eligibility,
      purchaseBlocked,labels,reminder,alternative:reminder?e.alternative??null:null});
  }
  const blank={offer:null,price:null,ownership:null,eligibility:null,purchaseBlocked:true,
    labels:[],reminder:null,alternative:null};
  for(const g of games.values()){
    if(g.coverage==="no_offers")counts.noOffers++;
    // When no active quote can carry the observation, report it once at
    // game level. Never revive an expired offer or synthesize a zero price.
    if(g.ownershipChanged&&!changedGames.has(g.gameId)){
      changedGames.add(g.gameId);
      counts.changed++;
      items.push({...gameFields(g),...blank,labels:["ownership_changed"],state:g.offers?"inactive_only":g.coverage});
    }else if(!changes&&!g.offers)items.push({...gameFields(g),...blank,state:g.coverage});
  }
  for(const appId of new Set(run.list.appIds??[])){
    const id=run.mapping?.get(appId);
    if(run.list.byGame?.has(id))continue;
    counts.unmapped++;
    const state=id===null?"unmapped":id===undefined?"missing_mapping":"invalid_mapping";
    if(!changes)items.push({...blank,gameId:null,steamAppIds:[appId],onWaitlist:false,
      coverage:"unknown",gameStatus:state,issues:[state],holding:{status:"unknown",evidence:null},state});
  }
  counts.changedGames=changedGames.size;
  counts.items=items.length;
  if(historical)counts.expiring24=counts.expiring48=0;
  return {items,counts};
}

// The keyed snapshot reference never exposes the store locator. Bind the
// cursor to the entire projected result, including local checkout evidence.
async function page(query,base,items,key,pins){
  const {name,limit,offset,issued,signature}=query;
  const digest=await mac(key,["page",name,limit,base,pins,items]);
  const sign=position=>mac(key,["offset",digest,position]);
  if(signature&&(offset>=items.length||await sign(offset)!==signature))return {status:"restart"};
  let end=Math.min(offset+limit,items.length);
  do{
    const nextCursor=end===items.length?null:[issued,end,await sign(end)].join(".");
    const slice=items.slice(offset,end);
    const value=base.listingObservation?
      {...base,listingObservation:{...base.listingObservation,items:slice},nextCursor}:
      {...base,items:slice,nextCursor};
    // MCP carries both JSON text and structuredContent.
    const body={structuredContent:value,content:[{type:"text",text:JSON.stringify(value)}]};
    if(encode.encode(JSON.stringify(body)).length<=maxBytes)return {value};
  }while(--end>offset);
  return {status:"oversized"};
}

// A different view and a distinct payload. Never put a derived delta in
// the strict items, counts, labels, checkout or official baseline fields.
async function listingsPage(query,target,previous,key,pins,base,ref){
  if(target.rounds.some(r=>r.end>query.issued))return {status:"stale"};
  const current=listingSample(target,query.issued);
  if(current.reason){
    const status=current.reason==="conflict"?"conflict":base.latestAttempt?.status==="failed"?"failed":
      current.reason==="missing"?"missing":target.run?"unknown":"partial";
    setStatus(base,status);
    base.historyCoverage=status==="conflict"?"conflict":"unknown";
    base.message+=" Listing observation unavailable ("+current.reason+").";
    return {value:base};
  }
  const before=listingSample(previous,query.issued);
  const prior=before.reason?null:before;
  const selected=target.run?base.official:base.latestAttempt;
  setStatus(base,selected.status);
  base.mode="snapshot";
  base.snapshotId=selected.snapshotId;
  base.historyCoverage=!target.run?"partial":!prior?"unknown":previous.run?"confirmed":"partial";
  base.message="Listed CNY amounts only. No checkout, purchase permission, promotion or reminder. Missing rows are unknown.";
  const summary=(s,snapshotId)=>({date:s.date,snapshotId,selection:s.selection,
    observedAt:s.run.prices.observedAt,prices:observationPrices(s.run.prices)});
  const priorId=!prior?null:previous.run?await ref(previous):
    await mac(key,["attempt",prior.date,prior.reference]);
  const {items,counts}=observeListings(current,prior,query.historical?current.end:query.issued);
  base.listingObservation={evidence:"listed_only",current:summary(current,base.snapshotId),
    previous:prior?summary(prior,priorId):null,previousUnavailable:before.reason??null,counts};
  return page(query,base,items,key,pins);
}

async function project(query,target,previous,key,pins,checks,schedule){
  const {name,date,view,issued,historical}=query;
  const statusOnly=name==="snapshot_status",changes=name==="daily_changes";
  const ref=day=>mac(key,["official",day.date,...day.identity]);
  const winner=target.run?target.rounds.find(r=>r.run===target.run):null;
  const selected=view==="latest"?target.recent:winner;
  const base=response(query,"missing");
  base.historyCoverage=target.coverage;
  base.attempts=target.rounds.length;
  if(winner)base.official=observation(winner,await ref(target),issued);
  if(target.recent){
    const id=winner===target.recent?base.official.snapshotId:
      await mac(key,["attempt",date,target.recent.reference]);
    base.latestAttempt=observation(target.recent,id,issued);
  }
  if(target.conflict)return {value:setStatus(base,"conflict")};
  const repeated=base.latestAttempt?.prices&&repeatedMissing(target);
  if(repeated)base.latestAttempt.prices.missingInEveryRegisteredAttempt=repeated.size;
  if(view==="listings")return listingsPage(query,target,previous,key,pins,base,ref);
  if(statusOnly){
    if(!historical){
      const state=await schedule();
      if(["account_changed","unconfirmed"].includes(state.status))return {status:state.status};
      base.schedule=state;
    }
    if(!winner&&base.schedule?.status==="running")return {value:setStatus(base,"running")};
  }
  if(!winner){
    if(base.latestAttempt){
      setStatus(base,base.latestAttempt.status==="failed"?"failed":"partial");
      base.historyCoverage="partial";
    }
    if(!selected||changes||statusOnly||selected.candidate)return {value:base};
  }
  const sample=view==="latest"?base.latestAttempt:base.official;
  setStatus(base,sample.status);
  if(!sample.complete&&(changes||sample.status==="failed"||!selected.run.prices)){
    base.historyCoverage="partial";
    return {value:base};
  }
  // An archived result describes the sample on its own date. Never offer
  // expired checkout assertions or seller reminders as live advice.
  const at=historical?Math.min(Date.parse(date+"T23:59:59.999+08:00"),target.recent.end):issued;
  if(target.rounds.some(r=>r.end>issued))return {status:"stale"};
  const claims=historical||statusOnly?[]:checks();
  if(!Array.isArray(claims))return {status:"unconfirmed"};
  const result=assessArchive(target,previous,selected,at,view==="latest"?"attempt":"official",claims);
  if(result.status!=="ok")return {value:setStatus(base,result.status==="conflict"?"conflict":"unknown")};
  if(statusOnly)return {value:base};
  const {report}=result;
  base.snapshotId=sample.snapshotId;
  base.historyCoverage=report.historyCoverage;
  base.sourceCoverage=report.sourceCoverage;
  base.comparisonAt=report.reportAt;
  base.mode=changes?report.baseline?report.mode:"no_baseline":"snapshot";
  if(previous&&report.baseline){
    base.baselineDate=report.baseline.date;
    base.baselineSnapshotId=await ref(previous);
    base.daysApart=report.baseline.daysApart;
  }
  const listing=rows(selected.run,report,changes,historical,repeated);
  base.counts=listing.counts;
  if(base.historyCoverage==="unknown")base.message="History coverage is unknown. No confirmed change or purchase permission.";
  else if(changes&&!previous)base.message="No earlier official date in the window. Observations only, no inferred new deals.";
  else if(report.mode==="gap")base.message="Separated observations. No day-over-day promotions or continuous streaks.";
  if(report.games.some(g=>g.libraryUnknown))
    base.message+=" Some Steam library comparisons are unknown because application history is incomplete.";
  if(historical)base.message+=" Historical sample only. No current eligibility or expiry reminders.";
  return page(query,base,listing.items,key,pins);
}

export function archiveReader(db,authority,checks,schedule){
  return async function queryArchive(name,args){
    const now=authority.clock(),window=retentionWindow(now);
    if(!window)throw new HistoryError("History clock unavailable.");
    const {scope="paid",view="official",date=window.today,limit=20,cursor}=args;
    const [issued,offset,signature]=cursor?cursor.split("."):[now,0];
    const query={name,scope,view,date,limit,issued:Number(issued),offset:Number(offset),signature,
      historical:date!==window.today};
    const state=age(date,window);
    if(cursor&&(scope!=="paid"||state!=="retained"||!Number.isSafeInteger(query.issued)||
      String(query.issued)!==issued||query.issued>now||now-query.issued>=lifetime||
      retentionWindow(query.issued)?.today!==window.today))throw new HistoryError(restart);
    if(state==="future"||state==="invalid")throw new HistoryError("Use a valid Beijing date no later than today.");
    if(scope!=="paid")return response(query,"disabled");
    if(state==="expired")return response(query,"expired");
    // Fresh managed installation. The host has confirmed an empty ledger.
    // Discovery and reading must not create a profile or a journal.
    if(db===null){
      if(cursor)throw new HistoryError(restart);
      const base=response(query,"missing");
      base.attempts=0;
      if(name==="snapshot_status"&&!query.historical)base.schedule=await schedule();
      return base;
    }
    const data=await archiveQuery(db,authority,{date,at:now,compare:name!=="snapshot_status",listings:view==="listings"},
      (...records)=>project(query,...records,checks,schedule));
    if(data.status==="account_changed")throw new HistoryError("Account changed. Reopen the active profile and start a new query.");
    if(data.status==="oversized")throw new HistoryError("A single archived record exceeds the response limit. No truncated page was returned.");
    if(cursor&&(!data.value?.snapshotId||authority.clock()-query.issued>=lifetime))throw new HistoryError(restart);
    if(data.value)return data.value;
    if(data.status==="stale"||data.status==="restart")throw new HistoryError(restart);
    const status=["partial","conflict","expired"].includes(data.status)?data.status:"unknown";
    return setStatus(response(query,status),status);
  };
}
