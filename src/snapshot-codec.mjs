import {check} from "./values.mjs";
import {evidenceKey,selectDays} from "./snapshot-days.mjs";
import {shape,validateRun,validateScope} from "./snapshot-validation.mjs";
import {validatePrices} from "./snapshot-price-validation.mjs";

const formatVersion=1;
const maps=new Set(["mapping","list.byGame","ownership.byGame","ownership.evidence"]);

// Only ordinary data properties survive JSON. Reject holes, accessors,
// hidden state and lossy numbers before any validation reads the object.
// Sort object keys, keeping pair and array order as observed.
function project(value,path="",depth=0){
  check(depth<=20);
  if(maps.has(path)){
    check(Object.getPrototypeOf(value)===Map.prototype&&!Reflect.ownKeys(value).length);
    return project([...value],"",depth+1);
  }
  if(value===null||typeof value==="string"||typeof value==="boolean")return value;
  if(typeof value==="number"){
    check(Number.isFinite(value)&&!Object.is(value,-0));
    return value;
  }
  check(typeof value==="object");
  const array=Array.isArray(value),keys=Reflect.ownKeys(value);
  check(Object.getPrototypeOf(value)===(array?Array.prototype:Object.prototype));
  function read(key){
    const prop=Object.getOwnPropertyDescriptor(value,key);
    check(typeof key==="string"&&prop?.enumerable&&Object.hasOwn(prop,"value"));
    return project(prop.value,path?path+"."+key:key,depth+1);
  }
  if(array){
    check(keys.length===value.length+1);
    return Array.from({length:value.length},(_,i)=>read(String(i)));
  }
  return Object.fromEntries(keys.sort().map(key=>[key,read(key)]));
}

function validated(run){
  const data=project(run);
  const interval=validateRun(run);
  if(interval){
    const {ids,start,end,beforePrices}=interval,{prices,diagnostics:d}=run,stats=d.performance;
    validatePrices(prices,ids,start,end);
    check((run.status==="failed")===!!prices.error);
    if(prices.error){
      check(evidenceKey(d.error)===evidenceKey({stage:"prices",...prices.error}));
      const errors=prices.batches.filter(b=>b.status==="failed").map(b=>b.error);
      // JSON parsing follows an OK response. Other errors may describe
      // either a failed send or a rejected response (e.g. HTTP 206).
      const failures=stats.failedRequests-stats.retries;
      check(failures>=errors.filter(e=>e.code==="http").length&&
        failures<=errors.filter(e=>e.code!=="invalid_json").length);
      const waits=errors.map(e=>e.retryAfterSeconds).filter(n=>n!==undefined);
      check(d.maxRetryAfterSeconds===(waits.length?Math.max(...waits):undefined));
    }
    const sent=prices.batches.filter(b=>b.status!=="not_started").length;
    check(stats.requests===beforePrices+sent);
  }
  return data;
}

// Format version belongs to the wire representation, not the account scope.
// Decode only this canonical spelling, including for nested JSON keys. This
// detects duplicate names that JSON.parse would otherwise silently overwrite.
export function encodeSnapshot(run){
  try{
    return JSON.stringify({formatVersion,run:validated(run)});
  }catch{throw Error("Invalid snapshot");}
}

export function decodeSnapshot(text){
  try{
    check(typeof text==="string");
    const envelope=JSON.parse(text);
    shape(envelope,"formatVersion run");
    check(envelope.formatVersion===formatVersion);
    const {run}=envelope;
    for(const path of maps){
      const parts=path.split("."),key=parts.pop(),parent=parts.length?run[parts[0]]:run;
      if(!Object.hasOwn(parent,key))continue;
      const pairs=parent[key];
      check(Array.isArray(pairs)&&pairs.every(p=>Array.isArray(p)&&p.length===2));
      const map=new Map(pairs);
      check(map.size===pairs.length);
      parent[key]=map;
    }
    check(encodeSnapshot(run)===text);
    return run;
  }catch{throw Error("Invalid snapshot");}
}

export function snapshotBytes(text){
  check(typeof text==="string","Invalid snapshot");
  return new TextEncoder().encode(text).byteLength;
}

// The caller supplies a trusted target independently of the stored attempt.
// Never substitute a successful same-day record for a failed rerun.
export function isOfficialCandidate(run,expected){
  try{
    project(expected);
    shape(expected,"scope date reportAt");
    validateScope(expected.scope);
    validated(run);
    check(Object.keys(expected.scope).every(k=>run.scope[k]===expected.scope[k]));
    const {attempt}=selectDays(run,[],expected.reportAt);
    return attempt.complete&&attempt.date===expected.date;
  }catch{return false;}
}
