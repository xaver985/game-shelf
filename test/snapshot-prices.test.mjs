import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick,setTimeout as delay} from "node:timers/promises";
import {rpc} from "../src/core.mjs";
import {itadClient,priceRows,priceTable} from "../src/itad.mjs";
import {measureRequests} from "../src/requests.mjs";
import {normalizeOfferBatch} from "../src/snapshot-offers.mjs";
import {collectPriceBatches} from "../src/snapshot-prices.mjs";

const now=Date.parse("2030-01-02T08:45:00+08:00");
const env={ITAD_API_KEY:"synthetic"};
const id=n=>"aa000000-0000-4000-8000-"+String(n).padStart(12,"0");
const ids=n=>Array.from({length:n},(_,i)=>id(i+1));
const deal=shop=>({shop:{id:shop,name:"Shop "+shop},price:{amount:10+shop,currency:"CNY"},cut:20});
const rowsFor=part=>part.map(id=>({id,deals:[deal(1)]}));
const counts=stats=>[stats.requests,stats.failedRequests,stats.retries];
const statuses=result=>result.batches.map(b=>b.status);

// Mock only fetch. Count physical POSTs, including any accidental retry or
// fallback. Assertions outside fetch avoid masking failures as network errors.
function fixture(reply){
  const requests=[],finished=[];
  let active=0,peak=0;
  const metrics=measureRequests(async(url,options)=>{
    const part=JSON.parse(options.body),index=requests.length;
    requests.push({url,part,method:options.method,signal:options.signal,
      apiKey:options.headers["ITAD-API-Key"]===env.ITAD_API_KEY,auth:options.headers.Authorization});
    peak=Math.max(peak,++active);
    try{
      const body=await reply(part,index);
      return body instanceof Response?body:Response.json(body);
    }finally{
      active--;
      finished.push(index);
    }
  });
  const api=itadClient(env,metrics.request,metrics.stats);
  return {api,requests,finished,stats:metrics.stats,get peak(){return peak;},
    collect:requested=>collectPriceBatches(requested,api,{now})};
}

function checkRequests(run,expected,sizes){
  assert.deepEqual(run.requests.map(r=>r.part.length),sizes);
  assert.deepEqual(run.requests.flatMap(r=>r.part),expected);
  for(const r of run.requests){
    assert.equal(r.url,"https://api.isthereanydeal.com/games/prices/v3?country=CN");
    assert.equal(r.method,"POST");
    assert(r.signal instanceof AbortSignal&&r.apiKey);
    assert.equal(r.auth,undefined);
  }
}

test("a valid ITAD table and the snapshot preserve all channels before cheapest-price selection",async()=>{
  const requested=ids(2);
  const rows=[{id:id(2),deals:[]},{id:id(1),deals:[deal(3),deal(1),deal(2)]}];
  const raw=fixture(()=>rows),strict=fixture(()=>rows);
  const table=await priceTable(strict.api,requested,"CN");
  const normalized=normalizeOfferBatch(requested,table,{now});
  const snapshot=await raw.collect(requested);
  assert(snapshot.pricesComplete&&normalized.complete);
  assert.deepEqual(snapshot.games,normalized.games);
  assert.deepEqual(snapshot.games[0].offers.map(o=>o.priceMinor),[1100,1200,1300]);
  assert.equal(snapshot.games[1].status,"no_offers");
  for(const run of [raw,strict])checkRequests(run,requested,[2]);
});

test("real priceTable and raw rows agree on supplied IDs, including omitted games and unknown terms",async()=>{
  const requested=ids(5);
  const rows=[{id:id(4),deals:null},{id:id(3)},{id:id(2),deals:[]},
    {id:id(1).toUpperCase(),deals:[{...deal(1),cut:0,drm:[],platforms:[{id:1,name:"OS"}],
      timestamp:"2030-01-02T00:44:00Z",url:"https://example.test/package/123?ref=keep"}]}];
  const raw=fixture(()=>rows),strict=fixture(()=>rows);
  const source=await priceRows(raw.api,requested,"CN");
  const table=await priceTable(strict.api,requested,"CN");
  assert(table instanceof Map);
  assert.equal(table.size,4);
  const result=normalizeOfferBatch(requested,table,{now});
  assert.deepEqual(result,normalizeOfferBatch(requested,source,{now}));
  assert.equal(result.complete,false);
  assert.deepEqual(result.games.map(g=>g.status),["no_discount","no_offers","invalid_row","invalid_row","missing"]);
  assert.deepEqual(result.games.slice(2,4).map(g=>g.issues),[["missing_deals"],["null_deals"]]);
  const [o]=result.games[0].offers;
  assert.deepEqual([o.editionId,o.productId,o.packageId,o.activation,o.license,o.renewal,o.startsAt],Array(7).fill(null));
  assert.deepEqual(o.platforms,[{id:1,name:"OS"}]);
  assert.equal(o.url,rows[3].deals[0].url);
  for(const run of [raw,strict])checkRequests(run,requested,[5]);
});

test("strict tables reject bad rows while one snapshot POST preserves unaffected games",async()=>{
  const requested=ids(2),valid=rowsFor(requested);
  for(const [rows,issue] of [
    [[...valid,{...valid[0],id:id(1).toUpperCase()}],"duplicateRows"],
    [[...valid,{id:id(3),deals:[]}],"unexpectedRows"],
    [[{id:id(1),deals:{}},valid[1]],"invalidRows"],
    [[null,valid[1]],"invalidRows"]
  ]){
    const strict=fixture(()=>rows),snapshot=fixture(()=>rows);
    await assert.rejects(priceTable(strict.api,requested,"CN"),{message:"Invalid prices",route:"/games/prices/v3"});
    const result=await snapshot.collect(requested);
    assert.equal(result.pricesComplete,false);
    assert.equal(result.coverage[issue],1);
    assert.deepEqual(result.games,normalizeOfferBatch(requested,rows,{now}).games);
    assert.equal(result.games[1].offers[0].priceMinor,1100);
    for(const run of [strict,snapshot])checkRequests(run,requested,[2]);
  }
});

test("ordinary steam_prices still spends one lookup and one strict price POST",async()=>{
  const rows=rowsFor(ids(1));
  for(const response of [rows,[...rows,...rows],rowsFor(ids(2)),[{id:id(1),deals:{}}]]){
    const paths=[];
    const {result}=await rpc({jsonrpc:"2.0",id:1,method:"tools/call",
      params:{name:"steam_prices",arguments:{appIds:[1]}}},env,async url=>{
      const path=new URL(url).pathname;
      paths.push(path);
      return Response.json(path.startsWith("/lookup/")?{"app/1":id(1)}:response);
    });
    assert.deepEqual(paths,["/lookup/id/shop/61/v1","/games/prices/v3"]);
    assert.deepEqual(counts(result._meta["gameshelf/performance"]),[2,0,0]);
    if(response===rows)assert.deepEqual(JSON.parse(result.content[0].text).results[0].prices,rows[0]);
    else{
      assert(result.isError);
      assert.equal(result.content[0].text,"Invalid prices");
      assert.equal(result._meta["gameshelf/route"],"/games/prices/v3");
    }
  }
});

test("a required US price validation failure stops JP prices and lows, valid markets still run",async()=>{
  const row={id:id(1),deals:[]},valid=[row];
  for(const us of [[row,row],[{...row,deals:42}],{},[{...row,id:id(2)}],valid]){
    const visits=[];
    const {result}=await rpc({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"steam_prices",
      arguments:{appIds:[1],countries:["CN","US","JP"],includeStoreLows:true}}},env,async url=>{
      const {pathname,searchParams}=new URL(url),country=searchParams.get("country");
      if(pathname==="/lookup/id/shop/61/v1"){
        visits.push("lookup");
        return Response.json({"app/1":row.id});
      }
      visits.push(country+pathname);
      if(pathname==="/games/storelow/v2")return Response.json([]);
      // Reproduce the review interleaving as CN's two requests settle.
      if(country==="US")for(let i=0;i<5;i++)await Promise.resolve();
      return Response.json(country==="US"?us:valid);
    });
    const markets=us===valid?["CN","US","JP"]:["CN","US"];
    assert.deepEqual(visits,["lookup",...markets.flatMap(cc=>[cc+"/games/prices/v3",cc+"/games/storelow/v2"])]);
    assert.deepEqual(counts(result._meta["gameshelf/performance"]),[us===valid?7:5,0,0]);
    if(us===valid)assert.deepEqual(JSON.parse(result.content[0].text).markets.map(m=>m.country),markets);
    else{
      assert(result.isError);
      assert.equal(result.content[0].text,"Invalid prices");
      assert.equal(result._meta["gameshelf/route"],"/games/prices/v3");
    }
  }
});

test("only required price validation closes the group with the original error",async()=>{
  const requested=ids(1),valid=rowsFor(requested);
  for(const bad of [null,[...valid,...valid]]){
    const optional=fixture((part,i)=>i===0?bad:rowsFor(part));
    await assert.rejects(priceTable(optional.api,requested,"CN",{optional:true}),/Invalid prices/);
    assert.equal(optional.api.group.signal.aborted,false);
    assert.equal((await priceTable(optional.api,requested,"CN")).size,1);
    const required=fixture(()=>bad);
    await assert.rejects(priceTable(required.api,requested,"CN"),error=>{
      assert.equal(error,required.api.group.signal.reason);
      return error.message==="Invalid prices"&&error.route==="/games/prices/v3";
    });
    await assert.rejects(priceTable(async()=>bad,requested,"CN"),/Invalid prices/);
  }
});

test("reject invalid or repeated IDs anywhere before dispatch and never infer wishlist coverage",async()=>{
  const run=fixture(rowsFor);
  for(const last of [id(1).toUpperCase(),"bad"]){
    await assert.rejects(run.collect([...ids(400),last]),/requested IDs/);
  }
  const empty=await run.collect([]);
  assert.equal(empty.scope,"prices");
  assert.equal(empty.pricesComplete,true);
  assert(!("wishlistComplete" in empty||"complete" in empty));
  assert.deepEqual(empty.games,[]);
  assert.equal(run.requests.length,0);
});

for(const [n,sizes] of [[200,[200]],[201,[200,1]],[401,[200,200,1]]]){
  test(n+" distinct games use the real two-slot scheduler and exact request boundaries",async()=>{
    const run=fixture(rowsFor),requested=ids(n);
    const result=await run.collect(requested);
    checkRequests(run,requested,sizes);
    assert.equal(run.peak,Math.min(2,sizes.length));
    assert.deepEqual(counts(run.stats),[sizes.length,0,0]);
    assert(result.pricesComplete);
    assert.deepEqual(result.games.map(g=>g.gameId),requested);
    assert.equal(result.coverage.validOffers,n);
    assert.deepEqual(statuses(result),sizes.map(()=>"complete"));
  });
}

test("930 games retain all 4180 offers in five POSTs even when the first slot finishes last",async()=>{
  const requested=ids(930);
  async function collect(slow){
    const run=fixture(async(part,index)=>{
      if(index===slow)await tick();
      return part.map(gameId=>({id:gameId,deals:Array.from({length:gameId<=id(460)?5:4},(_,j)=>deal(j+1))
        .reverse()})).reverse();
    });
    const result=await run.collect(requested.slice().reverse());
    checkRequests(run,requested,[200,200,200,200,130]);
    assert.equal(run.peak,2);
    assert.equal(run.finished.at(-1),slow);
    assert.deepEqual(counts(run.stats),[5,0,0]);
    assert.equal(result.pricesComplete,true);
    assert.deepEqual(result.games.map(g=>g.gameId),requested);
    assert.deepEqual(result.batches.map(b=>b.coverage.validOffers),[1000,1000,860,800,520]);
    assert.equal(result.coverage.validOffers,4180);
    for(const [i,game] of result.games.entries()){
      assert.deepEqual(game.offers.map(o=>o.shopId),i<460?[1,2,3,4,5]:[1,2,3,4]);
    }
    return result;
  }
  assert.deepEqual(await collect(0),await collect(1));
});

test("a single missing row in the middle batch makes an otherwise valid run incomplete",async()=>{
  const run=fixture((part,index)=>rowsFor(index===1?part.slice(1):part));
  const result=await run.collect(ids(401)),c=result.coverage;
  assert.equal(result.pricesComplete,false);
  assert.deepEqual([c.receivedGames,c.missingGames,c.failedGames,c.skippedGames],[400,1,0,0]);
  assert.deepEqual(statuses(result),["complete","incomplete","complete"]);
  assert.deepEqual(result.games[200],{gameId:id(201),status:"missing",offers:[]});
});

test("a single invalid price leaves other channels and later batches usable",async()=>{
  const run=fixture((part,index)=>{
    const rows=rowsFor(part);
    if(index===1)rows[0].deals.push({...deal(2),price:{amount:10.001,currency:"CNY"}},deal(3));
    return rows;
  });
  const result=await run.collect(ids(401));
  checkRequests(run,ids(401),[200,200,1]);
  assert.equal(result.pricesComplete,false);
  assert.deepEqual(statuses(result),["complete","incomplete","complete"]);
  assert.equal(result.coverage.missingGames,0);
  assert.equal(result.coverage.invalidOffers,1);
  assert.equal(result.coverage.validOffers,402);
  assert.deepEqual(result.games[200].issues,["invalid_price"]);
  assert.deepEqual(result.games[200].offers.map(o=>o.shopId),[1,3]);
  assert.equal(result.games.at(-1).offers.length,1);
});

test("cross-batch duplicates cannot hide an omission even with 401 returned rows for 401 IDs",async()=>{
  async function collect(slow){
    const run=fixture(async(part,index)=>{
      if(index===slow)await tick();
      const rows=rowsFor(part);
      if(index===1)rows[0]={id:id(1).toUpperCase(),deals:[deal(2)]};
      return rows;
    });
    const result=await run.collect(ids(401)),c=result.coverage;
    assert.equal(result.pricesComplete,false);
    assert.deepEqual([c.requestedGames,c.returnedRows,c.receivedGames,c.missingGames],[401,401,400,1]);
    assert.deepEqual([c.crossBatchDuplicates,c.unexpectedRows,c.validOffers],[1,1,399]);
    assert.deepEqual(result.games[0],{gameId:id(1),status:"duplicate",offers:[]});
    assert.deepEqual(result.games[200],{gameId:id(201),status:"missing",offers:[]});
    assert.deepEqual(statuses(result),["incomplete","incomplete","complete"]);
    assert.equal(result.batches[0].quarantined,1);
    assert.equal(result.batches[0].coverage.validOffers,199);
    assert.equal(result.batches[1].coverage.missingGames,1);
    return result;
  }
  assert.deepEqual(await collect(0),await collect(1));
});

test("two swapped rows fail per-request reconciliation even when the global ID set is exact",async()=>{
  const run=fixture((part,index)=>{
    const rows=rowsFor(part);
    rows[0].id=index===0?id(201):id(1);
    return rows;
  });
  const result=await run.collect(ids(201)),c=result.coverage;
  assert.equal(result.pricesComplete,false);
  assert.deepEqual(statuses(result),["incomplete","incomplete"]);
  assert.deepEqual([c.returnedRows,c.missingGames,c.unexpectedRows,c.crossBatchDuplicates],[201,2,2,0]);
  assert.equal(result.games[0].status,"missing");
  assert.equal(result.games[200].status,"missing");
});

test("a 429 stops admission, settles the other slot and preserves the first safe failure and final counters",async()=>{
  for(const lateFailure of [false,true]){
    const late=Promise.withResolvers();
    const run=fixture((part,index)=>{
      if(index===0)return late.promise;
      return new Response("private body",{status:429,headers:{"Retry-After":"12"}});
    });
    let returned=false;
    const pending=run.collect(ids(930)).then(result=>{returned=true;return result;});
    await tick();
    assert(run.api.group.signal.aborted);
    assert.equal(returned,false);
    assert.deepEqual(run.finished,[1]);
    assert.deepEqual(counts(run.stats),[2,1,0]);
    if(lateFailure)late.reject(Error("private transport details"));
    else late.resolve(rowsFor(ids(200)));
    const result=await pending,c=result.coverage;
    checkRequests(run,ids(400),[200,200]);
    assert.equal(result.pricesComplete,false);
    assert.deepEqual(result.error,{code:"http",route:"/games/prices/v3",status:429,retryAfterSeconds:12});
    assert.deepEqual(result.batches[1].error,result.error);
    if(lateFailure)assert.equal(result.batches[0].error.code,"connection");
    assert.deepEqual(statuses(result),[lateFailure?"failed":"complete","failed","not_started","not_started","not_started"]);
    assert.deepEqual([c.requestedGames,c.receivedGames,c.missingGames,c.failedGames,c.skippedGames],
      [930,lateFailure?0:200,0,lateFailure?400:200,530]);
    assert.equal(c.validOffers,lateFailure?0:200);
    assert.equal(result.games[200].status,"request_failed");
    assert.equal(result.games[400].status,"not_requested");
    assert.equal(result.games.length,930);
    assert.doesNotMatch(JSON.stringify([result.batches,c,result.error]),/private|synthetic|https:|aa000000|country=/);
    const final={...run.stats};
    assert.deepEqual(counts(final),[2,lateFailure?2:1,0]);
    await tick();
    assert.deepEqual(run.stats,final);
  }
});

test("timeout on the last 130 games preserves four completed batches without treating them as a full run",async()=>{
  const run=fixture((part,index)=>{
    if(index===4)throw new DOMException("private timeout detail","TimeoutError");
    return rowsFor(part);
  });
  const result=await run.collect(ids(930)),c=result.coverage;
  checkRequests(run,ids(930),[200,200,200,200,130]);
  assert.deepEqual(counts(run.stats),[5,1,0]);
  assert.deepEqual(statuses(result),["complete","complete","complete","complete","failed"]);
  assert.equal(result.pricesComplete,false);
  assert.deepEqual(result.error,{code:"timeout",route:"/games/prices/v3"});
  assert.deepEqual([c.validOffers,c.failedGames,c.missingGames,c.skippedGames],[800,130,0,0]);
  assert.equal(result.games.at(-1).status,"request_failed");
  assert.doesNotMatch(JSON.stringify(result),/private/);
});

test("non-array and unreadable JSON responses stop later requests without leaking the payload",async()=>{
  for(const slot of [0,1]){
    for(const invalid of [{private:"body"},null,new Response("private malformed JSON")]){
      const run=fixture((part,index)=>index===slot?invalid:rowsFor(part));
      const result=await run.collect(ids(401));
      assert.equal(result.pricesComplete,false);
      assert.equal(result.error.code,invalid instanceof Response?"invalid_json":"invalid_response");
      const expected=["complete","complete","not_started"];
      expected[slot]="failed";
      assert.deepEqual(statuses(result),expected);
      assert.equal(result.coverage.validOffers,200);
      assert.equal(result.coverage.failedGames,200);
      assert.equal(result.coverage.skippedGames,1);
      assert.doesNotMatch(JSON.stringify(result),/private/);
      checkRequests(run,ids(400),[200,200]);
      assert.deepEqual(counts(run.stats),[2,0,0]);
      assert.equal(run.peak,2);
    }
  }
});

test("a late structural error drains an already admitted third batch and keeps the first error",async()=>{
  for(const lateFailure of [false,true]){
    const second=Promise.withResolvers(),third=Promise.withResolvers();
    const run=fixture((part,i)=>i===0?rowsFor(part):i===1?second.promise:third.promise);
    let returned=false;
    const pending=run.collect(ids(401)).then(value=>{returned=true;return value;});
    await tick();
    checkRequests(run,ids(401),[200,200,1]);
    assert.equal(run.api.group.signal.aborted,false);
    second.resolve(null);
    await tick();
    assert.equal(run.api.group.signal.reason.message,"Invalid prices");
    assert.equal(returned,false);
    third.resolve(lateFailure?new Response(null,{status:429}):rowsFor([id(401)]));
    const result=await pending;
    assert.equal(result.pricesComplete,false);
    assert.equal(result.error.code,"invalid_response");
    assert.deepEqual(statuses(result),["complete","failed",lateFailure?"failed":"complete"]);
    assert.equal(result.coverage.validOffers,lateFailure?200:201);
    assert.equal(result.coverage.skippedGames,0);
    assert.deepEqual(counts(run.stats),[3,lateFailure?1:0,0]);
  }
});

test("a body read aborted by the client timeout keeps the ordinary ITAD error and safe category",async()=>{
  const api=itadClient(env,async(url,{signal})=>{
    const response=Response.json([]);
    response.json=()=>delay(1000,[],{signal});
    return response;
  });
  await assert.rejects(priceRows(api,ids(1),"CN",{timeout:1}),
    {message:"Invalid ITAD JSON",route:"/games/prices/v3",kind:"timeout"});
});
