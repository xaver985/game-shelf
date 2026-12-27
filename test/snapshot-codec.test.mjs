import test from "node:test";
import assert from "node:assert/strict";
import {dealCache} from "../src/deal-cache.mjs";
import {tokenProvider} from "../src/oauth.mjs";
import {decodeSnapshot,encodeSnapshot,isOfficialCandidate,snapshotBytes} from "../src/snapshot-codec.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {at,deal,expected,id,sample} from "./helpers/snapshot-fixture.mjs";

const day=86400000,hour=3600000;
const range=n=>Array.from({length:n},(_,i)=>i+1);
const maps=run=>[run.mapping,run.list.byGame,run.ownership.byGame,run.ownership.evidence];
const rows=keys=>keys.map(id=>({id,deals:[deal(1)]}));

// Compare the full ordered views, including their independently restored
// history. A prior official result can never certify the new attempt.
function roundTrip(run,eligible,history=[]){
  const text=encodeSnapshot(run),copy=decodeSnapshot(text);
  assert.deepEqual(copy,run);
  assert.equal(encodeSnapshot(copy),text);
  assert.equal(snapshotBytes(text),Buffer.byteLength(text,"utf8"));
  assert.equal(isOfficialCandidate(copy,expected),eligible);
  const prior=history.map(item=>decodeSnapshot(encodeSnapshot(item)));
  const reports={};
  for(const view of ["attempt","official"]){
    const options={view,reportAt:expected.reportAt};
    reports[view]=compareSnapshots(copy,prior,options);
    assert.deepEqual(reports[view],compareSnapshots(run,history,options));
  }
  return {copy,text,...reports};
}

test("codec preserves typed ordered maps, rich terms and UTF-8 bytes without mutating the attempt",async()=>{
  const run=await sample(),before=structuredClone(run);
  const {copy,text}=roundTrip(run,true);
  assert.deepEqual(run,before);
  assert.deepEqual(maps(copy).map(m=>[...m]),maps(before).map(m=>[...m]));
  assert.deepEqual([...copy.list.byGame.keys()],[id(2),id(1)]);
  assert.equal(copy.mapping.get(1),id(1));
  assert(!copy.mapping.has("1"));
  assert(snapshotBytes(text)>text.length);
  assert.doesNotMatch(text,/synthetic-key|synthetic-token|7656119/);
  assert.equal(encodeSnapshot(Object.fromEntries(Object.entries(run).reverse())),text);
});

test("empty lists are eligible with four empty maps and no lookup or price request",async()=>{
  const {copy,official}=roundTrip(await sample({wishes:[],waitlist:[]}),true);
  assert(maps(copy).every(m=>m instanceof Map&&m.size===0));
  assert.deepEqual([copy.diagnostics.performance.requests,official.selected.state,official.entries.length],[5,"empty",0]);
});

test("duplicate sources, shared UUIDs and separate ownership confirmations survive the join",async()=>{
  const gift={id:1,game:{id:id(3)},redeemed:false,note:"private-note"};
  const run=await sample({wishes:[4,1,2,3,5,6,4],waitlist:[{id:id(1)},{id:id(1).toUpperCase()}],
    library:[5,5],collection:[{id:id(6)},{id:id(6)}],copies:[gift,gift],subscriptions:[id(4)],
    mapping:keys=>Object.fromEntries(keys.map(k=>[k,id(k==="app/2"?1:Number(k.slice(4)))]))});
  const {copy,text,official}=roundTrip(run,true);
  assert.doesNotMatch(text,/private-note/);
  assert.deepEqual(copy.list.byGame.get(id(1)),{waitlist:true,appIds:[1,2]});
  assert.deepEqual(copy.diagnostics.overlap,{both:1,multipleApps:1});
  assert.equal(copy.ownership.evidence.get(id(3)).unredeemedCopies,1);
  assert.deepEqual(official.games.map(g=>g.ownership),["unowned","unredeemed","subscription","owned","owned"]);
  assert.deepEqual(official.entries.map(e=>e.purchaseBlocked),[false,true,true,true,true,true]);
});

test("all editions and voucher variants persist before display deduplication",async()=>{
  const a=deal(1,20,{editionId:1,voucher:"A"}),b=deal(1,22,{editionId:1,voucher:"B"});
  const run=await sample({prices:[{id:id(2),deals:[]},{id:id(1),deals:[b,a,deal(1,25,{editionId:2}),a]}]});
  const {copy,official}=roundTrip(run,true);
  assert.deepEqual([copy.prices.batches[0].rawOffers,official.counts.rawOffers,official.counts.offers],[4,4,3]);
  assert.equal(copy.prices.games[1].status,"no_offers");
  assert.deepEqual(official.entries.map(e=>e.offer.voucher),[null,"B","A"]);
});

test("unmapped, invalid and omitted lookup keys remain three distinct diagnostic outcomes",async()=>{
  const run=await sample({wishes:range(4),mapping:{"app/1":id(1),"app/2":null,"app/3":"private-malformed"}});
  const {copy,text,attempt,official}=roundTrip(run,false);
  assert.deepEqual([...copy.mapping],[[1,id(1)],[2,null],[3,"invalid"]]);
  assert(!copy.mapping.has(4));
  assert.doesNotMatch(text,/private-malformed/);
  assert.deepEqual(attempt.attempt.mapping,{requested:4,mapped:1,unmapped:1,invalid:1,missing:1});
  assert.equal(official.selected,null);
});

test("missing library mappings and uncertain redemption keep ownership unknown",async()=>{
  for(const options of [{library:[3],mapping:{"app/1":id(1),"app/2":id(2),"app/3":null}},
    {copies:[{game:{id:id(1)}},{game:{id:id(2)},redeemed:true}]}]){
    const {copy,attempt}=roundTrip(await sample(options),false);
    assert.deepEqual([...copy.ownership.byGame.values()],["unknown","unknown"]);
    assert.deepEqual(attempt.attempt.gaps,["ownership_unknown"]);
    assert(attempt.entries.every(e=>e.purchaseBlocked));
  }
});

test("missing price rows retain usable siblings without conferring purchase eligibility",async()=>{
  const {copy,attempt,official}=roundTrip(await sample({prices:rows([id(1)])}),false);
  assert.deepEqual([copy.status,copy.prices.games[1].status,copy.prices.coverage.missingGames],["complete","missing",1]);
  assert.deepEqual([attempt.entries.length,attempt.entries[0].purchaseBlocked,official.selected],[1,true,null]);
});

test("foreign currency leaves an issue and preserves only the valid CNY offer",async()=>{
  const foreign=deal(2,20,{price:{currency:"USD",amount:20}});
  const run=await sample({prices:[{id:id(1),deals:[deal(1),foreign]},{id:id(2),deals:[]}]});
  const {copy,text}=roundTrip(run,false);
  assert.deepEqual(copy.prices.games[0].issues,["currency_mismatch"]);
  assert.equal(copy.prices.coverage.invalidOffers,1);
  assert.equal(copy.prices.coverage.validOffers,1);
  assert.doesNotMatch(text,/USD/);
});

test("duplicate, malformed and unexpected price rows keep their separate coverage counters",async()=>{
  const run=await sample({prices:[...rows([id(1),id(1),id(3)]),{id:id(2),deals:null},{id:"private-invalid"}]});
  const {copy}=roundTrip(run,false),c=copy.prices.coverage;
  assert.deepEqual([c.duplicateRows,c.invalidRows,c.unexpectedRows],[1,2,1]);
  assert.deepEqual(copy.prices.games.map(g=>g.status),["duplicate","invalid_row"]);
});

test("a second batch repeating an earlier game leaves the first response quarantined",async()=>{
  const run=await sample({wishes:range(201),prices:keys=>rows(keys.length===1?[...keys,id(1)]:keys)});
  const {copy}=roundTrip(run,false);
  assert.deepEqual(copy.prices.batches.map(b=>b.quarantined),[1,0]);
  assert.deepEqual([copy.prices.coverage.crossBatchDuplicates,copy.prices.games[0].status],[1,"duplicate"]);
});

test("a failed list has no mapping field and never becomes an empty success",async()=>{
  const {copy,official}=roundTrip(await sample({collection:null}),false);
  assert.equal(copy.diagnostics.failedSource,"collection");
  assert(!Object.hasOwn(copy,"mapping"));
  assert(!Object.hasOwn(copy.ownership,"evidence"));
  assert.deepEqual([copy.status,official.mode],["failed","no_official"]);
});

test("a lookup HTTP failure retains the lists and failed counts without fabricating null mappings",async()=>{
  const {copy,text}=roundTrip(await sample({mapping:new Response("private-body",{status:500})}),false);
  assert.doesNotMatch(text,/private-body/);
  assert.deepEqual(copy.mapping,new Map());
  assert.equal(copy.diagnostics.mapping.wishlist.failed,2);
  assert.equal(copy.diagnostics.error.status,500);
  assert(!Object.hasOwn(copy,"prices"));
});

test("429 preserves backoff, the successful sibling and all unstarted batches",async()=>{
  const run=await sample({wishes:range(930),prices:keys=>keys[0]===id(1)?
    new Response("private-body",{status:429,headers:{"Retry-After":"45"}}):rows(keys)});
  const {copy,text}=roundTrip(run,false),c=copy.prices.coverage;
  assert.doesNotMatch(text,/private-body/);
  assert.deepEqual([copy.diagnostics.performance.requests,copy.diagnostics.maxRetryAfterSeconds],[9,45]);
  assert.deepEqual([c.receivedGames,c.failedGames,c.skippedGames],[200,200,530]);
  assert.deepEqual(copy.prices.batches.map(b=>b.status),["failed","complete","not_started","not_started","not_started"]);
});

test("explicit restarts persist only the sanitized failure shell at each stage",async()=>{
  for(const key of ["waitlist","mapping","prices"]){
    const run=await sample({[key]:{restartRequired:true,note:"private-body"}});
    const {copy,text}=roundTrip(run,false);
    assert.equal(copy.restartRequired,true);
    const fields=key==="waitlist"?["error","failedSource","performance"]:["error","performance"];
    assert.deepEqual(Object.keys(copy.diagnostics).sort(),fields);
    assert.deepEqual([copy.list,copy.ownership],[{complete:false},{complete:false}]);
    assert.doesNotMatch(text,/private-body|ab000000|"mapping":|"prices":/);
  }
});

const priced=(now,amount)=>sample({now,prices:keys=>keys.map(key=>({id:key,
  deals:[deal(1,key===id(2)?amount:25)]}))});

test("both restored views order a 500 fen drop before an unchanged two-day listing",async()=>{
  const yesterday=await priced(at-day,30),today=await priced(at,25);
  const {attempt,official}=roundTrip(today,true,[yesterday]);
  for(const report of [attempt,official]){
    const {priceDrops,unchanged,compressed}=report.counts;
    assert.deepEqual([report.mode,priceDrops,unchanged,compressed],["adjacent",1,1,1]);
    assert.deepEqual(report.entries.map(e=>[e.gameId,e.deltaMinor,e.unchangedDays,e.purchaseBlocked]),
      [[id(2),-500,0,false],[id(1),0,2,false]]);
    assert.equal(report.games[1].lowest.deltaMinor,-500);
  }
});

test("an elapsed Beijing day stays complete only for its own target date",async()=>{
  const {copy,attempt,official}=roundTrip(await sample({now:at-day}),false);
  assert.deepEqual([attempt.mode,attempt.attempt.complete,official.selected],["stale",true,null]);
  assert(attempt.entries.every(e=>e.purchaseBlocked));
  assert(isOfficialCandidate(copy,{...expected,date:"2036-02-29"}));
});

test("sampling across Beijing midnight excludes both dates even with full coverage",async()=>{
  const midnight=Date.parse("2036-03-01T00:00:00+08:00");
  const {copy,attempt}=roundTrip(await sample({now:midnight-1,finish:midnight}),false);
  assert.deepEqual(attempt.attempt.gaps,["cross_midnight"]);
  assert(!isOfficialCandidate(copy,{...expected,date:"2036-02-29"}));
  assert(isOfficialCandidate(await sample({now:midnight}),{...expected,reportAt:midnight}));
});

test("a failed rerun cannot borrow today's selected official record",async()=>{
  const first=await priced(at-hour,40);
  const failed=await sample({prices:new Response("private-body",{status:500})});
  const {attempt,official}=roundTrip(failed,false,[first]);
  assert.deepEqual([attempt.mode,attempt.entries.length,official.selected.complete],["failed",0,true]);
  assert.equal(official.attempt.complete,false);
  assert.equal(official.games[1].lowest.currentMinor,4000);
});

test("a later complete attempt retains its own evidence and leaves the first daily observation intact",async()=>{
  const yesterday=await priced(at-day,25),first=await priced(at-hour,40),later=await priced(at,25);
  const {attempt,official}=roundTrip(later,true,[first,yesterday]);
  const entry=attempt.entries.find(e=>e.gameId===id(2));
  assert.deepEqual([entry.offer.priceMinor,entry.unchangedDays,entry.display],[2500,0,"standard"]);
  assert.deepEqual([official.games[1].lowest.currentMinor,official.games[1].lowest.deltaMinor],[4000,1500]);
});

for(const variant of ["plain","url-drm","long-url"]){
  test("930 games and 4180 offers round trip with "+variant+" listings",async t=>{
    const calls=[];
    const run=await sample({wishes:range(930),waitlist:[{id:id(930)}],calls,prices:keys=>keys.map(id=>{
      const n=Number(id.slice(-12)),extra={};
      if(variant!=="plain"){
        extra.productId="game-"+n;
        extra.drm=[{id:2,name:"Steam"}];
        extra.url="https://store.invalid/games/"+n;
        if(variant==="long-url")extra.url+="?context="+"A".repeat(300);
      }
      return {id,deals:range(n<=460?5:4).map(shop=>deal(shop,10+shop,extra)).reverse()};
    }).reverse()});
    // Only the sizing samples fix the wall-clock duration for reproducible byte counts.
    run.diagnostics.performance.elapsedMs=0;
    const {copy,text,official}=roundTrip(run,true);
    assert.equal(calls.length,12);
    assert.deepEqual(calls.slice(5).map(([,size])=>size),[500,430,200,200,200,200,130]);
    assert.deepEqual([copy.prices.coverage.validOffers,official.counts.games,official.counts.offers],[4180,930,4180]);
    t.diagnostic(variant+" UTF-8 bytes "+snapshotBytes(text)+", requests "+calls.length);
  });
}

test("a warm mapping cache and a successful OAuth retry preserve candidate eligibility",async()=>{
  const cache=dealCache(null,expected.scope.account),calls=[];
  const cold=await sample({now:at-hour,cache});
  assert.equal(cold.diagnostics.performance.mappingMisses,2);
  let token={access:"synthetic-old",refresh:"synthetic-refresh"},exchanges=0;
  const store={read:()=>token,write:value=>{token=value;},lock:task=>task()};
  const getAccess=tokenProvider({ITAD_CLIENT_ID:"synthetic-client",ITAD_CLIENT_SECRET:"synthetic-secret"},
    store,async()=>{
      exchanges++;
      return Response.json({access_token:"synthetic-new",expires_in:3600});
    },()=>at);
  const run=await sample({cache,calls,getAccess,waitlist:(_,init)=>init.headers.Authorization==="Bearer synthetic-new"?
    [{id:id(2)}]:new Response("private-body",{status:401})});
  const {copy,text}=roundTrip(run,true),p=copy.diagnostics.performance;
  assert.deepEqual([p.mappingHits,p.mappingMisses,p.requests,p.failedRequests,p.retries,exchanges],[2,0,7,1,1,1]);
  assert(!calls.some(([route])=>route==="/lookup/id/shop/61/v1"));
  assert.doesNotMatch(text,/private-body|synthetic-(old|new|refresh|client|secret)/);
});

test("two in-flight 429s preserve both batch waits and the longer backoff",async()=>{
  const run=await sample({wishes:range(201),prices:keys=>new Response(null,{status:429,
    headers:{"Retry-After":keys[0]===id(1)?"11":"90"}})});
  const {copy}=roundTrip(run,false),d=copy.diagnostics;
  assert.deepEqual(copy.prices.batches.map(b=>b.error.retryAfterSeconds),[11,90]);
  assert.deepEqual([d.error.retryAfterSeconds,d.maxRetryAfterSeconds],[11,90]);
  assert.deepEqual([d.performance.requests,d.performance.failedRequests,copy.prices.coverage.failedGames],[8,2,201]);
});
