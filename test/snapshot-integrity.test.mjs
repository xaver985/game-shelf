import test from "node:test";
import assert from "node:assert/strict";
import {decodeSnapshot,encodeSnapshot,isOfficialCandidate} from "../src/snapshot-codec.mjs";
import {at,expected,id,sample} from "./helpers/snapshot-fixture.mjs";

// Build damaged wire data without asking the production encoder to accept
// it. First prove the same construction works on the untouched control.
const wire=run=>JSON.stringify({formatVersion:1,run},(_,v)=>v instanceof Map?[...v]:v);
function rejectChanges(original,changes){
  const control=decodeSnapshot(encodeSnapshot(original));
  assert.deepEqual(decodeSnapshot(wire(control)),original);
  for(const [name,change] of Object.entries(changes)){
    const run=structuredClone(control);
    change(run);
    const text=wire(run);
    assert.equal(isOfficialCandidate(run,expected),false,name);
    assert.throws(()=>encodeSnapshot(run),name);
    assert.throws(()=>decodeSnapshot(text),name);
  }
}

test("only a versioned envelope is readable and duplicate JSON names cannot overwrite evidence",async()=>{
  const text=encodeSnapshot(await sample()),data=JSON.parse(text);
  for(const input of [null,data,"","{","null","[]",JSON.stringify(data.run),text+"{}",
    JSON.stringify({...data,formatVersion:2}),JSON.stringify({...data,formatVersion:"1"}),
    JSON.stringify({...data,raw:{payload:"upstream"}})]){
    assert.throws(()=>decodeSnapshot(input));
  }
  // Both spellings decode to the same name. A bare JSON.parse would
  // silently keep the second (valid) value.
  const duplicate=text.replace(/"priceMinor"\s*:/,'"price\\u004dinor":-1,"priceMinor":');
  assert.notEqual(duplicate,text);
  assert.deepEqual(JSON.parse(duplicate),data);
  assert.throws(()=>decodeSnapshot(duplicate));
});

test("all four maps reject duplicate keys, aliases and malformed pairs before reconstruction",async()=>{
  const text=encodeSnapshot(await sample());
  for(const entries of [r=>r.mapping,r=>r.list.byGame,r=>r.ownership.byGame,r=>r.ownership.evidence]){
    const data=JSON.parse(text),pairs=entries(data.run),[key,value]=pairs[0];
    const alias=typeof key==="number"?String(key):key.toUpperCase();
    assert.notEqual(alias,key);
    for(const duplicate of [key,alias]){
      pairs.push([duplicate,value]);
      assert.throws(()=>decodeSnapshot(JSON.stringify(data)));
      pairs.pop();
    }
    for(const pair of [[key],[key,value,null],null]){
      pairs[0]=pair;
      assert.throws(()=>decodeSnapshot(JSON.stringify(data)));
    }
  }
});

test("in-memory type errors cannot disappear during JSON serialization",async()=>{
  const control=await sample();
  for(const change of [
    r=>r.mapping=[...r.mapping],
    r=>r.startedAt=new Date(at),
    r=>r.prices.games[0].offers[0].voucher=NaN,
    r=>r.mapping.extra="upstream",
    r=>r.list.appIds.extra="upstream",
    r=>delete r.list.appIds[0],
    r=>Object.defineProperty(r.scope,"account",{get(){return expected.scope.account;}}),
    r=>Object.defineProperty(r,"hidden",{value:"upstream"}),
    r=>r[Symbol("payload")]=true,
    r=>r.diagnostics.loop=r,
    r=>r.diagnostics.failedSource=undefined
  ]){
    const run=structuredClone(control);
    change(run);
    assert.equal(isOfficialCandidate(run,expected),false);
    assert.throws(()=>encodeSnapshot(run));
  }
});

test("the candidate must match every independent scope field, Beijing date and reference time",async()=>{
  const run=await sample();
  assert.equal(isOfficialCandidate(run,expected),true);
  for(const [key,value] of Object.entries({account:"other",source:"other",market:"US",currency:"USD",
    group:"giveaway",version:2})){
    const scope={...expected.scope,[key]:value};
    assert.equal(isOfficialCandidate(run,{...expected,scope}),false,key);
    delete scope[key];
    assert.equal(isOfficialCandidate(run,{...expected,scope}),false,key);
  }
  for(const options of [undefined,{},{...expected,scope:null},{...expected,date:"2036-02-30"},
    {...expected,date:"2036-03-02"},{...expected,reportAt:at-1},{...expected,reportAt:NaN}]){
    assert.equal(isOfficialCandidate(run,options),false);
  }
});

test("a complete attempt cannot carry extra payloads, unsupported scope or failure state",async()=>{
  rejectChanges(await sample(),{
    restart:r=>r.restartRequired=true,
    failure:r=>r.status="failed",
    stage:r=>r.diagnostics.failedSource="waitlist",
    scopeVersion:r=>r.scope.version=2,
    source:r=>r.scope.source=r.prices.source="unknown",
    currency:r=>r.scope.currency=r.prices.currency="USD",
    market:r=>r.prices.market="US",
    extraMap:r=>r.debug={byGame:[[id(1),"raw"]]},
    raw:r=>r.diagnostics.sources.library.response={games:[]},
    trace:r=>r.diagnostics.performance.url="https://example.invalid/",
    impossibleRequests:r=>r.diagnostics.performance.failedRequests=100,
    noRequests:r=>r.diagnostics.performance.requests=0,
    cacheHits:r=>r.diagnostics.performance.mappingHits=500
  });
});

test("the five inputs, mapping counts and joined wishlist must describe the same members",async()=>{
  rejectChanges(await sample(),{
    missingSource:r=>delete r.diagnostics.sources.collection,
    extraSource:r=>r.diagnostics.sources.other=r.diagnostics.sources.library,
    inflatedCount:r=>r.diagnostics.sources.wishlist.records++,
    directCount:r=>r.diagnostics.sources.waitlist.records=0,
    appCount:r=>r.diagnostics.mapping.uniqueApps=1,
    mappedCount:r=>r.diagnostics.mapping.wishlist.mapped--,
    overlap:r=>r.diagnostics.overlap.both=0,
    duplicateApp:r=>r.list.appIds.push(1),
    missingKey:r=>r.mapping.delete(1),
    unrequestedKey:r=>r.mapping.set(3,id(1)),
    wrongType:r=>r.mapping.set(1,"missing"),
    wrongTarget:r=>r.mapping.set(1,id(2)),
    emptyJoin:r=>r.list.byGame.clear(),
    direct:r=>r.list.byGame.get(id(2)).waitlist=false,
    indirect:r=>r.list.byGame.get(id(1)).appIds=[2]
  });
});

test("ownership needs matching evidence and sufficient source records for each positive claim",async()=>{
  rejectChanges(await sample(),{
    missing:r=>r.ownership.evidence.delete(id(1)),
    extra:r=>r.ownership.byGame.set(id(3),"owned"),
    unknownLibrary:r=>r.ownership.unresolvedLibrary=1,
    conflict:r=>r.ownership.byGame.set(id(1),"owned"),
    subscription:r=>r.ownership.evidence.get(id(1)).subscription=true,
    redeemed:r=>r.ownership.evidence.get(id(1)).redeemedCopy=true,
    pending:r=>r.ownership.evidence.get(id(1)).unredeemedCopies=null,
    steam:r=>{
      r.ownership.evidence.get(id(1)).inSteam=true;
      r.ownership.byGame.set(id(1),"owned");
    },
    collection:r=>{
      r.ownership.evidence.get(id(1)).inCollection=true;
      r.ownership.byGame.set(id(1),"owned");
    },
    copies:r=>{
      r.ownership.evidence.get(id(1)).unredeemedCopies=1;
      r.ownership.byGame.set(id(1),"unredeemed");
    }
  });
});

test("a library entirely shared with the wishlist cannot own an unrelated waitlist game",async()=>{
  const run=await sample({library:[1,2],mapping:{"app/1":id(1),"app/2":id(1)}});
  assert.equal(isOfficialCandidate(run,expected),true);
  // Both library apps map to the first game. The number of mapped apps
  // alone could otherwise appear to support two owned games.
  rejectChanges(run,{unrelated:r=>{
    r.ownership.evidence.get(id(2)).inSteam=true;
    r.ownership.byGame.set(id(2),"owned");
  }});
});

test("observation times must be real instants in collection order, including every response",async()=>{
  const iso=delta=>new Date(at+delta).toISOString();
  rejectChanges(await sample({finish:at+1000}),{
    invalidDay:r=>r.startedAt="2036-02-30T00:45:00.000Z",
    backwards:r=>r.finishedAt=iso(-1),
    beforeStart:r=>r.diagnostics.sources.library.observedAt=iso(-1),
    // The fifth source needs at least three earlier completions before
    // admission, even if all instants are inside the interval.
    copiesFirst:r=>{
      r.startedAt=iso(-2);
      r.diagnostics.sources.copies.observedAt=iso(-1);
    },
    afterMapping:r=>r.diagnostics.sources.copies.observedAt=iso(1),
    afterValuation:r=>r.diagnostics.mapping.observedAt=iso(1),
    beforeValuation:r=>r.prices.batches[0].receivedAt=iso(-1),
    afterFinish:r=>r.prices.batches[0].receivedAt=iso(1001),
    absent:r=>delete r.prices.batches[0].receivedAt
  });
});

test("price IDs, row states and local counts are checked even with matching grand totals",async()=>{
  const run=await sample({wishes:Array.from({length:201},(_,i)=>i+1)});
  assert.equal(isOfficialCandidate(run,expected),true);
  rejectChanges(run,{
    duplicate:r=>r.prices.games[0].gameId=id(2),
    wrongId:r=>r.prices.games[0].gameId=id(999),
    wrongStatus:r=>r.prices.games[0].status="no_offers",
    flag:r=>r.prices.pricesComplete=false,
    invalidTotal:r=>r.prices.coverage.returnedRows--,
    repeatedIndex:r=>r.prices.batches[1].index=0,
    rawOffers:r=>r.prices.batches[1].rawOffers++,
    missingTime:r=>delete r.prices.batches[1].receivedAt,
    offset:r=>{
      const [a,b]=r.prices.batches;
      a.coverage.validOffers--; a.rawOffers--;
      b.coverage.validOffers++; b.rawOffers++;
    }
  });
});

test("normalized offers must have integer amounts, explicit terms, valid activity and HTTPS links",async()=>{
  const invalid={priceMinor:0.5,regularMinor:-1,discountPercent:100,shopId:"1",shopName:{name:"shop"},
    url:"http://store.invalid/",license:" ",activation:[{id:null,name:null}],platforms:[],
    state:"expired",startsAt:"2036-03-11T00:00:00.000Z",reportedAt:"2036-02-30T00:00:00.000Z",
    renewal:{period:"month",priceMinor:1.5},productId:0,packageId:{},voucher:123};
  const offer=r=>r.prices.games[0].offers[0];
  const changes={missing:r=>delete offer(r).voucher,unsafe:r=>offer(r).priceMinor=2**53,
    contradictory:r=>offer(r).regularMinor=offer(r).priceMinor,raw:r=>offer(r).activation[0].payload=[]};
  for(const [key,value] of Object.entries(invalid))changes[key]=r=>offer(r)[key]=value;
  rejectChanges(await sample(),changes);
});

test("a real 429 or restart is diagnostic only and cannot carry unsanitized or contradictory data",async()=>{
  const limited=await sample({prices:new Response(null,{status:429,headers:{"Retry-After":"45"}})});
  const restart=await sample({prices:{restartRequired:true}});
  for(const run of [limited,restart]){
    assert.equal(isOfficialCandidate(decodeSnapshot(encodeSnapshot(run)),expected),false);
  }
  rejectChanges(limited,{
    success:r=>r.status="complete",
    shorterBackoff:r=>r.diagnostics.maxRetryAfterSeconds=44,
    badRetry:r=>r.prices.batches[0].error.retryAfterSeconds=-1,
    unexpectedRoute:r=>r.prices.error.route="/games/prices/v3?payload=raw",
    wrongStage:r=>r.diagnostics.error.stage="lists",
    raw:r=>r.diagnostics.error.message="upstream body"
  });
  rejectChanges(restart,{
    sources:r=>r.diagnostics.sources={},
    resurrected:r=>r.mapping=new Map(),
    badCode:r=>r.diagnostics.error.code="upstream body",
    wrongRoute:r=>r.diagnostics.error.route="/unknown"
  });
  const failed=await sample({waitlist:new Response(null,{status:500})});
  assert.equal(failed.diagnostics.failedSource,"waitlist");
  rejectChanges(failed,{mismatch:r=>r.diagnostics.error.route="/collection/copies/v1"});
});

test("diagnostics cannot erase observed request or lookup failures or invent cache writes",async()=>{
  const limited=await sample({prices:new Response(null,{status:429})});
  rejectChanges(limited,{noFailedRequests:r=>r.diagnostics.performance.failedRequests=0});
  const pair=await sample({wishes:Array.from({length:201},(_,i)=>i+1),
    prices:keys=>new Response(null,{status:429,headers:{"Retry-After":keys.length===200?"10":"90"}})});
  rejectChanges(pair,{
    lostFailure:r=>r.diagnostics.performance.failedRequests=1,
    lostWait:r=>r.diagnostics.maxRetryAfterSeconds=10
  });
  const failed=await sample({waitlist:new Response(null,{status:500})});
  rejectChanges(failed,{noListRequests:r=>{
    r.diagnostics.performance.requests=0;
    r.diagnostics.performance.failedRequests=0;
  }});
  const mapping=await sample({mapping:new Response(null,{status:500})});
  rejectChanges(mapping,{
    tooFewRequests:r=>r.diagnostics.performance.requests=1,
    missingInsteadOfFailed:r=>{
      const counts=r.diagnostics.mapping.wishlist;
      counts.missing=counts.failed;
      counts.failed=0;
    }
  });
  rejectChanges(await sample(),{tooManyWrites:r=>r.diagnostics.performance.cacheOversize=43});
});

const apps=n=>Array.from({length:n},(_,i)=>i+1);
const throttle=seconds=>new Response(null,{status:429,headers:{"Retry-After":String(seconds)}});

// Spell the canonical V1 data independently, including for corrupted runs.
// Compare against a real collector output before changing any one invariant.
function canonical(run){
  return JSON.stringify({formatVersion:1,run},(_,value)=>{
    if(value instanceof Map)return [...value];
    if(!value||typeof value!=="object"||Array.isArray(value))return value;
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]));
  });
}

function checkAttempt(run,eligible,changes={}){
  const text=canonical(run),copy=decodeSnapshot(text);
  assert.deepEqual(copy,run);
  assert.equal(encodeSnapshot(run),text);
  assert.equal(isOfficialCandidate(copy,expected),eligible);
  const accepted=[];
  function probe(name,operation){
    try{operation();accepted.push(name);}
    catch(error){assert.equal(error.message,"Invalid snapshot");}
  }
  for(const [name,change] of Object.entries(changes)){
    const damaged=structuredClone(run);
    change(damaged);
    const stored=canonical(damaged);
    probe(name+" encode",()=>encodeSnapshot(damaged));
    probe(name+" decode",()=>decodeSnapshot(stored));
    if(isOfficialCandidate(damaged,expected)!==false)accepted.push(name+" candidate");
  }
  assert.deepEqual(accepted,[]);
}

test("one failed lookup accounts for its request and every uncached app in that batch",async()=>{
  const run=await sample({mapping:new Response(null,{status:500})});
  const {mapping,performance,error}=run.diagnostics;
  assert.deepEqual([error.status,mapping.uniqueApps,mapping.wishlist.failed,performance.requests],[500,2,2,6]);
  checkAttempt(run,false,{
    missingCall:r=>r.diagnostics.performance.requests=5,
    extraCalls:r=>r.diagnostics.performance.requests=43,
    missing:r=>{const w=r.diagnostics.mapping.wishlist;w.failed--;w.missing++;},
    skipped:r=>{const w=r.diagnostics.mapping.wishlist;w.failed--;w.skipped++;}
  });
});

test("one mapping response cannot extend its own retry delay",async()=>{
  const run=await sample({mapping:throttle(30)});
  assert.deepEqual([run.diagnostics.error.retryAfterSeconds,run.diagnostics.maxRetryAfterSeconds],[30,30]);
  checkAttempt(run,false,{extraWait:r=>r.diagnostics.maxRetryAfterSeconds=86400});
});

test("concurrent lookups keep the longest delay, overlapping apps and an unstarted tail",async()=>{
  const run=await sample({wishes:apps(1001),library:[1,501,1001],
    mapping:keys=>throttle(keys[0]==="app/1"?12:150)});
  const {mapping:m,error,performance,maxRetryAfterSeconds}=run.diagnostics;
  assert.deepEqual([error.retryAfterSeconds,maxRetryAfterSeconds,performance.requests],[12,150,7]);
  assert.deepEqual([m.wishlist.failed,m.wishlist.skipped,m.library.failed,m.library.skipped],[1000,1,2,1]);
  checkAttempt(run,false);
});

test("a null mapping adds no cache entry and a confirmed collection game remains owned",async()=>{
  let writes=0;
  const run=await sample({wishes:[],library:[3],collection:[{id:id(2)}],mapping:{"app/3":null},
    cache:{read:()=>null,write:()=>{writes++;}}});
  assert.deepEqual([writes,run.diagnostics.performance.mappingMisses,run.ownership.byGame.get(id(2))],[0,1,"owned"]);
  checkAttempt(run,true,{
    inventedWrite:r=>r.diagnostics.performance.cacheWriteErrors=1,
    inventedOversize:r=>r.diagnostics.performance.cacheOversize=1
  });
});

test("a new mapping can incur a genuine cache write failure after a read error and OAuth retry",async()=>{
  const run=await sample({getAccess:old=>old?"fresh":"initial",
    waitlist:(_,init)=>init.headers.Authorization==="Bearer initial"?new Response(null,{status:401}):[],
    cache:{read(){throw Error("read");},write(){throw Error("write");}}});
  const p=run.diagnostics.performance;
  assert.deepEqual([p.cacheReadErrors,p.cacheWriteErrors,p.mappingMisses,p.retries,p.failedRequests],[1,1,2,1,1]);
  checkAttempt(run,true);
});

test("a successful HTTP response with malformed JSON cannot increment failedRequests",async()=>{
  const run=await sample({prices:new Response("{")});
  assert.deepEqual([run.prices.batches[0].error.code,run.diagnostics.performance.failedRequests],["invalid_json",0]);
  checkAttempt(run,false,{inventedFailure:r=>r.diagnostics.performance.failedRequests++});
});

test("price transport failures, partial responses and body failures keep their distinct HTTP counts",async()=>{
  const timeout=()=>new DOMException("timeout","TimeoutError");
  for(const [prices,failures] of [
    [()=>{throw Error("offline");},1],[()=>{throw timeout();},1],[Response.error(),1],
    [new Response(null,{status:206}),0],[new Response(new ReadableStream({start(c){c.error(timeout());}})),0],
    [{},0]
  ]){
    const run=await sample({prices});
    assert.equal(run.diagnostics.performance.failedRequests,failures);
    checkAttempt(run,false);
  }
  const mixed=await sample({wishes:apps(201),prices:keys=>keys.length===200?
    new Response("{"):new Response(null,{status:500})});
  assert.deepEqual(mixed.prices.batches.map(b=>b.error.code),["invalid_json","http"]);
  assert.equal(mixed.diagnostics.performance.failedRequests,1);
  checkAttempt(mixed,false);
});

test("a failed price request cannot erase the successful sibling or its own batch report",async()=>{
  const offer={shop:{id:1},price:{amount:25,currency:"CNY"},cut:50};
  const run=await sample({wishes:apps(201),prices:keys=>keys.length===200?
    keys.map(id=>({id,deals:[offer]})):{}});
  const {coverage}=run.prices;
  assert.deepEqual([coverage.validOffers,coverage.failedGames,run.diagnostics.performance.requests],[200,1,8]);
  assert.equal(run.diagnostics.error.route,"/games/prices/v3");
  checkAttempt(run,false,{lostTable:r=>delete r.prices});
});

test("size limits before dispatch retain the diagnostic attempt without a price table",async()=>{
  for(const [n,stage,requests] of [[2001,"prices",10],[10001,"mapping",5]]){
    const run=await sample({wishes:apps(n)});
    assert.deepEqual([run.diagnostics.error.stage,run.diagnostics.performance.requests],[stage,requests]);
    assert(!Object.hasOwn(run,"prices"));
    checkAttempt(run,false);
  }
});

for(const [source,stage,min] of [["waitlist","lists",1],["mapping","mapping",6],["prices","prices",6]]){
  test("restart at "+stage+" requires a request at that stage without retaining discarded rows",async()=>{
    // Direct waitlist games can reach prices without any Steam lookup.
    const run=await sample({wishes:source==="prices"?[]:[1],[source]:{restartRequired:true}});
    assert.equal(run.restartRequired,true);
    assert.equal(run.diagnostics.error.stage,stage);
    assert(!Object.hasOwn(run.diagnostics,"sources")&&!Object.hasOwn(run,"prices"));
    checkAttempt(run,false,{lostRequest:r=>r.diagnostics.performance.requests=min-1});
  });
}

for(const [count,failed,from,to] of [[501,501,500,501],[1001,1,1000,1001]]){
  test("a known lookup order cannot move a null result into a "+(count===501?"failed":"skipped")+" tail",async()=>{
    const run=await sample({wishes:apps(count),library:[1],mapping:keys=>keys[0]==="app/"+failed?
      new Response(null,{status:500}):Object.fromEntries(keys.map(k=>[k,null]))});
    assert.equal(run.mapping.get(from),null);
    assert(!run.mapping.has(to));
    checkAttempt(run,false,{move:r=>{
      r.mapping.delete(from);
      r.mapping.set(to,null);
    }});
  });
}

test("a cached last app is retained even when the first uncached batch fails after a retry",async()=>{
  const run=await sample({wishes:apps(501),library:[1,501],getAccess:old=>old?"fresh":"initial",
    waitlist:(_,init)=>init.headers.Authorization==="Bearer initial"?new Response(null,{status:401}):[],
    cache:{read:()=>({expires:at+1000,value:[[501,id(501)]]})},mapping:throttle(15)});
  const {performance:p,mapping:m}=run.diagnostics;
  assert.deepEqual([p.requests,p.retries,p.failedRequests,p.mappingHits,p.mappingMisses],[7,1,2,1,500]);
  assert.deepEqual([m.wishlist.failed,m.library.failed,run.mapping.get(501)],[500,1,id(501)]);
  checkAttempt(run,false,{extraWait:r=>r.diagnostics.maxRetryAfterSeconds=16});
});

test("known cache hits shift the failed lookup boundary without changing the original app order",async()=>{
  for(const cached of [1,501]){
    const run=await sample({wishes:apps(502),cache:{read:()=>({expires:at+1000,value:[[cached,id(cached)]]})},
      mapping:keys=>keys.length===1?new Response(null,{status:500}):Object.fromEntries(keys.map(k=>[k,null]))});
    const last=cached===1?501:500;
    assert.equal(run.mapping.get(last),null);
    assert.equal(run.mapping.get(cached),id(cached));
    assert(!run.mapping.has(502));
    checkAttempt(run,false,{shift:r=>{
      r.mapping.delete(last);
      r.mapping.set(502,null);
    }});
  }
});
