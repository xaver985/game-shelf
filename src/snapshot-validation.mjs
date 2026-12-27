import {check,timestamp,uuid} from "./values.mjs";
import {listRoutes} from "./snapshot-sources.mjs";
import {priceRoute} from "./itad.mjs";

export const natural=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>natural(n)&&n>0;
const game=id=>uuid(id)&&id===id.toLowerCase();
const names=fields=>fields?fields.split(" "):[];

export function shape(obj,required,optional=""){
  check(obj&&Object.getPrototypeOf(obj)===Object.prototype);
  const keys=names(required),allowed=keys.concat(names(optional));
  check(keys.every(k=>Object.hasOwn(obj,k))&&Object.keys(obj).every(k=>allowed.includes(k)));
}

export function instant(value){
  const ms=timestamp(value);
  check(Number.isFinite(ms)&&new Date(ms).toISOString()===value);
  return ms;
}

export function validateScope(scope){
  shape(scope,"account source market currency group version");
  check(typeof scope.account==="string"&&scope.account.trim()&&scope.version===1&&
    scope.source==="itad"&&scope.market==="CN"&&scope.currency==="CNY"&&scope.group==="paid");
}

const sourceRoutes={wishlist:"/IWishlistService/GetWishlist/v1/",library:"/IPlayerService/GetOwnedGames/v1/",
  ...listRoutes};
const sourceNames=Object.keys(sourceRoutes);
const routes={
  lists:[...Object.values(sourceRoutes),"/oauth/token/"],
  mapping:["/lookup/id/shop/61/v1"],prices:[priceRoute]
};
const wait=n=>natural(n)&&n<=86400;
const lookupSize=500;
const writeFailures=p=>p.cacheWriteErrors+p.cacheOversize;

function diagnostics(d,failed){
  const p=d.performance;
  shape(p,"requests failedRequests retries mappingHits mappingMisses priceHits priceMisses infoHits infoMisses cacheReadErrors cacheWriteErrors cacheOversize elapsedMs");
  check(Object.values(p).every(natural)&&p.requests<=43&&p.failedRequests<=p.requests&&
    p.retries<=3&&p.retries<=p.failedRequests&&p.priceHits+p.priceMisses+p.infoHits+p.infoMisses===0);
  // There is just one optional mapping-cache read and at most one write.
  check(p.cacheReadErrors<=1&&writeFailures(p)<=1&&
    (!p.cacheReadErrors||!p.mappingHits&&p.mappingMisses>0)&&
    (!writeFailures(p)||p.mappingMisses>0));
  if(!failed){
    check(p.failedRequests===p.retries);
    return;
  }
  const e=d.error;
  shape(e,"stage code","route status retryAfterSeconds");
  check(Object.hasOwn(routes,e.stage)&&typeof e.stage==="string");
  if(e.route!==undefined)check(routes[e.stage].includes(e.route));
  if(e.code==="http"){
    check(e.route&&natural(e.status)&&e.status>=100&&e.status<600&&!(e.status>=200&&e.status<300));
    if(e.route!=="/oauth/token/")check(p.failedRequests>p.retries);
  }else{
    check(e.status===undefined&&(e.code==="invalid_response"||
      e.route&&["invalid_json","timeout","connection"].includes(e.code)));
  }
  if(e.stage==="lists"){
    check(p.mappingHits+p.mappingMisses===0&&p.requests<=5+p.retries);
  }else check(p.requests>=5+p.retries);
  if(e.stage==="mapping")check(!writeFailures(p));
  if(d.maxRetryAfterSeconds!==undefined)check(wait(d.maxRetryAfterSeconds));
  if(e.retryAfterSeconds!==undefined)
    check(e.status===429&&wait(e.retryAfterSeconds)&&e.retryAfterSeconds<=d.maxRetryAfterSeconds);
  if(d.failedSource!==undefined){
    check(e.stage==="lists"&&sourceNames.includes(d.failedSource));
    if(e.route)check(e.route==="/oauth/token/"?Object.hasOwn(listRoutes,d.failedSource):
      sourceRoutes[d.failedSource]===e.route);
  }
}

function sources(d,start,end,complete){
  const keys=sourceNames.join(" ");
  shape(d.sources,complete?keys:"",complete?"":keys);
  if(!complete)check(Object.keys(d.sources).length<5&&!Object.hasOwn(d.sources,d.failedSource));
  check(d.performance.requests>=Object.keys(d.sources).length+d.performance.retries);
  // Launch order is fixed, completion order is not. At most one earlier
  // source can still be unfinished when another slot starts a new request.
  let last=start,earliest=start,latest=start;
  for(const name of sourceNames){
    if(!Object.hasOwn(d.sources,name)){
      earliest=latest;
      latest=Infinity;
      continue;
    }
    const s=d.sources[name];
    shape(s,"rows records observedAt"+(name==="copies"?" invalidGames":""));
    check(natural(s.rows)&&natural(s.records)&&s.records<=s.rows&&!!s.rows===!!s.records);
    if(name==="copies")check(natural(s.invalidGames)&&s.invalidGames<=s.records);
    const at=instant(s.observedAt);
    check(earliest<=at&&at<=end);
    earliest=Math.min(latest,at);
    latest=Math.max(latest,at);
    last=Math.max(last,at);
  }
  return last;
}

const outcomes=["mapped","unmapped","missing","invalid","failed","skipped"];
function counts(c,total,failed){
  shape(c,"requested "+outcomes.join(" "));
  check(Object.values(c).every(natural)&&c.requested===total&&
    outcomes.reduce((sum,k)=>sum+c[k],0)===total);
  if(!failed)check(!c.failed&&!c.skipped);
}

// An app shared by both sources has one outcome. We retain the two
// histograms, not the library IDs. Test whether their union can fit the
// known batch sizes without guessing which specific apps overlap.
function mappingFits({wishlist:w,library:l,uniqueApps},minMapped,failed=0,skipped=0){
  const fixed={failed,skipped};
  let minimum=0,maximum=0;
  for(const k of outcomes){
    let low=Math.max(w[k],l[k]),high=w[k]+l[k];
    if(k==="mapped")low=Math.max(low,minMapped);
    if(Object.hasOwn(fixed,k)){
      if(fixed[k]<low||fixed[k]>high)return false;
      low=high=fixed[k];
    }
    if(low>high)return false;
    minimum+=low;
    maximum+=high;
  }
  return minimum<=uniqueApps&&uniqueApps<=maximum;
}

function mappingTrace({list,mapping,diagnostics},failed){
  const {mapping:m,performance:p,error,maxRetryAfterSeconds}=diagnostics;
  const {uniqueApps,wishlist,library}=m;
  const {mappingHits:hits,mappingMisses:misses}=p;
  check(hits+misses===0||hits+misses===uniqueApps);
  if(!failed){
    // lookup writes only after at least one new confirmed mapping.
    check(mappingFits(m,hits+writeFailures(p)));
    return;
  }
  const sent=p.requests-5-p.retries,transport=p.failedRequests-p.retries;
  if(!sent)check(!error.route&&error.code==="invalid_response"&&!transport&&maxRetryAfterSeconds===undefined);
  if(uniqueApps>10000){
    check(!sent&&!hits&&!misses&&wishlist.skipped===wishlist.requested&&library.skipped===library.requested);
    return;
  }
  const pending=uniqueApps-hits,batches=Math.ceil(pending/lookupSize);
  // A missing key can fail the first admitted batch before the actual send.
  const admitted=sent||1;
  check(admitted<=batches&&(!sent||sent>=Math.min(2,batches)));
  const skipped=Math.max(0,pending-admitted*lookupSize);
  const last=Math.min(lookupSize,pending-(admitted-1)*lookupSize);
  // Recover positions only with the full sorted input and identifiable
  // hits. If all confirmed IDs were cached, omit them before partitioning.
  const canFail=Array(admitted).fill(true);
  if(uniqueApps===wishlist.requested&&(!hits||hits===wishlist.mapped)){
    let index=0;
    for(const app of list.appIds){
      if(hits&&game(mapping.get(app)))continue;
      const batch=Math.floor(index++/lookupSize);
      // Even an explicit null proves the batch returned a result.
      if(!mapping.has(app))continue;
      check(batch<admitted);
      canFail[batch]=false;
    }
  }
  const lastOpen=canFail.pop(),earlierOpen=canFail.includes(true);
  function possible(count,apps){
    // A longer wait needs a second 429, separate from the first error.
    if(error.retryAfterSeconds!==maxRetryAfterSeconds&&
      (count<2||transport<=Number(error.code==="http")))return false;
    if(transport>count-Number(error.code==="invalid_json"||!error.route))return false;
    return mappingFits(m,hits,apps,skipped);
  }
  // One or both slots can fail. Only the last batch can be short.
  check(lastOpen&&possible(1,last)||earlierOpen&&possible(1,lookupSize)||
    lastOpen&&earlierOpen&&possible(2,lookupSize+last));
}

function ordered(items,valid){
  check(Array.isArray(items)&&items.every((value,i)=>valid(value)&&(!i||items[i-1]<value)));
}

// Reconstruct wish membership from the two independent source lists. A
// missing lookup key is distinct from explicit null and invalid evidence.
function members(run,failed){
  const {list,mapping,diagnostics:d}=run;
  const {wishlist:w,library:l,uniqueApps}=d.mapping;
  shape(list,"complete appIds gameIds byGame");
  check(list.complete===true&&mapping instanceof Map&&list.byGame instanceof Map);
  ordered(list.appIds,positive);
  ordered(list.gameIds,game);
  check(list.appIds.length===d.sources.wishlist.records&&list.gameIds.length===d.sources.waitlist.records);
  counts(w,list.appIds.length,failed);
  counts(l,d.sources.library.records,failed);
  check(natural(uniqueApps)&&uniqueApps>=Math.max(w.requested,l.requested)&&uniqueApps<=w.requested+l.requested);
  mappingTrace(run,failed);
  const direct=new Set(list.gameIds),groups=new Map(list.gameIds.map(id=>[id,[]]));
  let mapped=0,unmapped=0,invalid=0;
  for(const app of list.appIds){
    if(!mapping.has(app))continue;
    const id=mapping.get(app);
    if(id===null)unmapped++;
    else if(id==="invalid")invalid++;
    else{
      check(game(id));
      mapped++;
      if(!groups.has(id))groups.set(id,[]);
      groups.get(id).push(app);
    }
  }
  check(mapped===w.mapped&&unmapped===w.unmapped&&invalid===w.invalid&&mapping.size===mapped+unmapped+invalid);
  check(list.byGame.size===groups.size);
  let both=0,multiple=0;
  for(const [id,apps] of groups){
    const item=list.byGame.get(id);
    shape(item,"waitlist appIds");
    check(item.waitlist===direct.has(id)&&Array.isArray(item.appIds)&&apps.length===item.appIds.length&&
      apps.every((n,i)=>item.appIds[i]===n));
    if(item.waitlist&&apps.length)both++;
    if(apps.length>1)multiple++;
  }
  shape(d.overlap,"both multipleApps");
  check(d.overlap.both===both&&d.overlap.multipleApps===multiple);
  return [...groups.keys()].sort();
}

// Recompute each decision from its retained evidence. A gap in an unrelated
// library item cannot erase positive ownership, or prove a negative.
function owners(run,ids){
  const {ownership:o,diagnostics:{mapping:m,sources:s}}=run;
  shape(o,"complete unresolvedLibrary byGame evidence");
  const unresolved=m.library.requested-m.library.mapped;
  check(o.complete===true&&o.unresolvedLibrary===unresolved&&o.byGame instanceof Map&&
    o.evidence instanceof Map&&o.byGame.size===ids.length&&o.evidence.size===ids.length);
  let steam=0,saved=0,copies=0,unknown=0,sharedApps=0,directSteam=0;
  for(const id of ids){
    const e=o.evidence.get(id);
    shape(e,"inSteam inCollection unredeemedCopies redeemedCopy subscription","copiesIncomplete");
    check((e.inSteam===true||e.inSteam===(unresolved?null:false))&&typeof e.inCollection==="boolean"&&
      typeof e.redeemedCopy==="boolean"&&(e.subscription===true||e.subscription===null));
    if(e.copiesIncomplete!==undefined){
      check(e.copiesIncomplete===true&&(e.unredeemedCopies===null||positive(e.unredeemedCopies)));
      unknown++;
    }else check(natural(e.unredeemedCopies));
    if(e.inSteam){
      steam++;
      const apps=run.list.byGame.get(id).appIds.length;
      sharedApps+=apps;
      if(!apps)directSteam++;
    }
    if(e.inCollection)saved++;
    copies+=(e.unredeemedCopies??0)+Number(e.redeemedCopy);
    const status=e.inSteam||e.inCollection?"owned":e.unredeemedCopies>0?"unredeemed":e.subscription?
      "subscription":e.inSteam===null||e.copiesIncomplete||e.redeemedCopy?"unknown":"unowned";
    check(o.byGame.get(id)===status);
  }
  // Every shared mapped app has to point to a Steam-positive wish. A
  // positive direct-only wish needs its own, non-shared library mapping.
  const w=m.wishlist,l=m.library,shared=w.requested+l.requested-m.uniqueApps;
  const gaps=outcomes.filter(k=>k!=="mapped").reduce((sum,k)=>sum+Math.min(w[k],l[k]),0);
  check(shared<=gaps+Math.min(sharedApps,l.mapped-directSteam));
  check(steam<=l.mapped&&saved<=s.collection.records&&
    unknown<=s.copies.invalidGames&&copies<=s.copies.records-s.copies.invalidGames);
}

function incomplete(part){
  shape(part,"complete");
  check(part.complete===false);
}

// Validate the collector's successive stages, including the small failure
// shells. Returning null means this attempt never retained a price table.
export function validateRun(run){
  const {diagnostics:d,status,scope}=run;
  const failed=status==="failed",restart=run.restartRequired===true;
  check(failed||status==="complete");
  validateScope(scope);
  const start=instant(run.startedAt),end=instant(run.finishedAt);
  check(start<=end);
  const top="scope status startedAt finishedAt diagnostics list ownership";
  const trace="performance"+(failed?" error":"");
  const extra=failed?"failedSource maxRetryAfterSeconds":"";
  if(restart){
    check(failed);
    shape(run,top+" restartRequired");
    shape(d,trace,extra);
    diagnostics(d,failed);
    // A restart requires an actual 2xx response in the affected stage.
    // Earlier list reads and known mapping misses have already completed.
    const p=d.performance,stage=d.error.stage;
    const lists=stage==="lists"?0:5;
    const lookups=stage==="prices"?Math.ceil(p.mappingMisses/lookupSize):0;
    check(p.requests-p.failedRequests>=lists+lookups+1);
    incomplete(run.list);
    incomplete(run.ownership);
    return null;
  }
  const listsFailed=failed&&d.error.stage==="lists";
  shape(d,trace+" sources"+(listsFailed?"":" mapping overlap"),extra);
  diagnostics(d,failed);
  const last=sources(d,start,end,!listsFailed);
  if(listsFailed){
    shape(run,top);
    incomplete(run.list);
    incomplete(run.ownership);
    return null;
  }
  const mappingFailed=failed&&d.error.stage==="mapping";
  shape(d.mapping,"uniqueApps wishlist library"+(mappingFailed?"":" observedAt"));
  const ids=members(run,mappingFailed);
  if(mappingFailed){
    shape(run,top+" mapping");
    incomplete(run.ownership);
    return null;
  }
  const mappedAt=instant(d.mapping.observedAt);
  check(last<=mappedAt&&mappedAt<=end&&d.mapping.uniqueApps<=10000);
  owners(run,ids);
  const p=d.performance;
  const beforePrices=5+p.retries+Math.ceil((d.mapping.uniqueApps-p.mappingHits)/lookupSize);
  if(!Object.hasOwn(run,"prices")){
    // A local preflight error (e.g. the 2,000-game limit) has no provider
    // route. Once pricing starts, even a failed attempt retains its table.
    check(failed&&d.error.stage==="prices"&&d.error.code==="invalid_response"&&!d.error.route&&
      p.requests===beforePrices&&p.failedRequests===p.retries&&d.maxRetryAfterSeconds===undefined);
    shape(run,top+" mapping");
    return null;
  }
  shape(run,top+" mapping prices");
  check(mappedAt<=instant(run.prices.observedAt));
  return {ids,start,end,beforePrices};
}
