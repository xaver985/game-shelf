import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {dealCache} from "../src/deal-cache.mjs";
import {itadClient,lookup} from "../src/itad.mjs";
import {tokenProvider} from "../src/oauth.mjs";
import {collectSnapshot} from "../src/snapshot-collect.mjs";
import {compareSnapshots} from "../src/snapshot-compare.mjs";

const hour=3600000,day=24*hour,at=Date.parse("2036-03-01T08:45:00+08:00"),reportAt=at+15*60000;
const iso=t=>new Date(t).toISOString();
const id=n=>"ab000000-0000-4000-8000-"+String(n).padStart(12,"0");
const price=amount=>({amount,currency:"CNY"});
const deal=(shop,amount=25,extra={})=>({shop:{id:shop},price:price(amount),regular:price(50),
  cut:Math.round(100-amount*2),...extra});
const sequence=n=>Array.from({length:n},(_,i)=>i+1);
const paths={
  wishes:"/IWishlistService/GetWishlist/v1/",library:"/IPlayerService/GetOwnedGames/v1/",
  wait:"/waitlist/games/v1",collection:"/collection/games/v1",copies:"/collection/copies/v1",
  mapping:"/lookup/id/shop/61/v1",prices:"/games/prices/v3"
};
const env={STEAM_ID64:"76561190000000000",STEAM_API_KEY:"private-key",ITAD_API_KEY:"private-key",
  ITAD_ACCESS_TOKEN:"private-token"};
const revision="synthetic-account";
const official=(current,history=[])=>compareSnapshots(current,history,{reportAt,view:"official"});
const attempt=(current,...history)=>compareSnapshots(current,history,{reportAt});
const count=run=>run.diagnostics.performance.requests;
const sizes=parts=>parts.map(part=>part.length);

// Replace only transport. Keep the real Steam/ITAD readers, lookup, batch
// scheduler, ownership join, normalization and daily comparison.
function fixture({wishes=[],library=[],wait=[],collection=[],copies=[],responses={},now=at,auth={}}={}){
  const calls=[],mappings=[],prices=[],unexpected=[];
  let active=0,peak=0;
  const defaults={
    wishes:{response:{items:wishes.map(appid=>({appid}))}},
    library:{response:{game_count:library.length,games:library.map(appid=>({appid}))}},
    wait,collection,copies,
    mapping:keys=>Object.fromEntries(keys.map(k=>[k,id(Number(k.slice(4)))])),
    prices:ids=>ids.map(id=>({id,deals:[deal(1)]})).reverse()
  };
  async function request(url,init){
    const {pathname,searchParams}=new URL(url);
    const kind=Object.keys(paths).find(k=>paths[k]===pathname);
    const args=init.body?JSON.parse(init.body):undefined;
    if(!kind||init.method!==(args?"POST":"GET")||init.redirect!=="manual"||
      kind==="library"&&searchParams.get("include_appinfo")!=="0"||
      kind==="prices"&&searchParams.get("country")!=="CN")unexpected.push(kind??"other");
    calls.push(kind);
    if(kind==="mapping")mappings.push(args);
    if(kind==="prices")prices.push(args);
    peak=Math.max(peak,++active);
    try{
      await tick();
      const handler=Object.hasOwn(responses,kind)?responses[kind]:defaults[kind];
      const result=typeof handler==="function"?await handler(args,init):handler;
      return result instanceof Response?result:Response.json(result);
    }finally{active--;}
  }
  return {calls,mappings,prices,get peak(){return peak;},get active(){return active;},
    async collect(options={}){
      const result=await collectSnapshot({...env,...auth},{request,clock:()=>now,account:()=>revision,...options});
      assert.deepEqual(unexpected,[]);
      assert.equal(active,0);
      assert(peak<=2);
      return result;
    }};
}

test("two days join both original lists, not library-only games or titles, and find a hidden drop",async()=>{
  function round(now,second){
    return fixture({now,wishes:[3,2,1,2],library:[4,5,4],wait:[
      {gameId:id(3),title:"same"},{game:{id:id(1).toUpperCase()}},{id:id(3),title:"same"},{id:id(4)}
    ],collection:[{game:{id:id(2)}},{id:id(99),title:"same"}],
    copies:[{game:{id:id(4)},redeemed:false,note:"private-note"}],
    responses:{mapping:()=>({"app/1":id(1),"app/2":id(1).toUpperCase(),"app/3":id(2),
      "app/4":id(4),"app/5":id(5)}),
    prices:ids=>ids.map(key=>({id:key,deals:key===id(1)?[deal(2,second),deal(1,20)]:[deal(1)]})).reverse()}});
  }
  const yesterday=await round(at-day,30).collect(),client=round(at,25),run=await client.collect();
  assert.equal(count(yesterday),7);
  assert.deepEqual([count(run),client.peak],[7,2]);
  assert.deepEqual(client.mappings,[sequence(5).map(n=>"app/"+n)]);
  assert.deepEqual(client.prices,[sequence(4).map(id)]);
  assert.deepEqual(run.list.appIds,[1,2,3]);
  assert.deepEqual(run.list.gameIds,[id(1),id(3),id(4)]);
  assert.deepEqual([...run.mapping],[[1,id(1)],[2,id(1)],[3,id(2)]]);
  assert.deepEqual(run.list.byGame.get(id(1)),{waitlist:true,appIds:[1,2]});
  assert.deepEqual(run.list.byGame.get(id(2)),{waitlist:false,appIds:[3]});
  assert.deepEqual(run.diagnostics.overlap,{both:1,multipleApps:1});
  const {sources}=run.diagnostics;
  assert.deepEqual(Object.keys(sources).sort(),["collection","copies","library","waitlist","wishlist"]);
  for(const name of ["wishlist","waitlist"])assert.deepEqual(sources[name],{rows:4,records:3,observedAt:iso(at)});
  assert.equal(run.ownership.evidence.get(id(4)).unredeemedCopies,1);
  assert.equal(run.ownership.evidence.get(id(4)).inSteam,true);
  const report=official(run,[yesterday,run]);
  assert.deepEqual([report.mode,report.market,report.currency,report.source],["adjacent","CN","CNY","itad"]);
  assert.deepEqual(report.games.map(g=>g.ownership),["unowned","owned","unowned","owned"]);
  assert.equal(report.counts.rawOffers,5);
  assert.equal(report.counts.priceDrops,1);
  assert.equal(report.games[0].lowest.deltaMinor,0);
  const drop=report.entries.find(e=>e.labels.includes("price_drop"));
  assert.deepEqual([drop.offer.shopId,drop.deltaMinor],[2,-500]);
  assert(report.entries.filter(e=>[id(2),id(4)].includes(e.gameId)).every(e=>e.purchaseBlocked));
  assert.doesNotMatch(JSON.stringify(run.diagnostics),/private|synthetic|7656119|ab000000|https?:/);
});

test("complete offers survive collection, display dedup and zero prices do not imply an Epic giveaway",async()=>{
  const rich=deal(3,0.29,{cut:99,editionId:1,productId:"product",packageId:9,license:"permanent",
    drm:[{id:61,name:"Steam"}],platforms:[{id:1}],voucher:"code",renewal:{period:"month",price:price(30)},
    startsAt:iso(at-hour),expiry:iso(at+hour),timestamp:iso(at-1),url:"https://example.invalid/item"});
  const row={id:id(1),deals:[rich,rich,deal(3,10,{editionId:2}),deal(4,0)]};
  const f=fixture({wishes:[1],responses:{prices:[row]}}),run=await f.collect(),report=official(run,[run]);
  assert.deepEqual([report.counts.rawOffers,report.counts.offers,run.prices.batches[0].rawOffers],[4,3,4]);
  const offer=run.prices.games[0].offers.find(o=>o.productId);
  assert.deepEqual(offer,{shopId:3,shopName:null,priceMinor:29,regularMinor:5000,discountPercent:99,editionId:1,
    productId:"product",packageId:9,license:"permanent",activation:rich.drm,platforms:[{id:1,name:null}],
    voucher:"code",renewal:{period:"month",priceMinor:3000},state:"active",url:rich.url,
    reportedAt:rich.timestamp,startsAt:rich.startsAt,expiresAt:rich.expiry});
  assert.equal(report.entries.find(e=>e.offer.priceMinor===0).ineligibleReason,"zero_price");
  assert.equal(run.scope.group,"paid");
  assert.equal(f.calls.length,7);
});

test("true empty lists are complete without mapping, prices or profile enrichment",async()=>{
  const f=fixture({responses:{library:{response:{game_count:0}}}}),run=await f.collect();
  assert.deepEqual([official(run,[run]).selected.state,count(run),run.prices.pricesComplete],["empty",5,true]);
  assert.deepEqual([f.mappings,f.prices],[[],[]]);
  assert.deepEqual(run.ownership.byGame,new Map());
});

test("only stable UUIDs are priced, and every unmapped wish prevents a new official record",async()=>{
  for(const [classification,value] of [["missing",undefined],["unmapped",null],["invalid","bad"]]){
    const f=fixture({wishes:[1,2],wait:[{id:id(1)}],responses:{mapping:()=>({"app/1":id(1),"app/2":value})}});
    const run=await f.collect(),report=attempt(run);
    assert.equal(run.mapping.has(2),value!==undefined);
    assert.equal(run.mapping.get(2),value==="bad"?"invalid":value);
    assert.deepEqual(run.list.appIds,[1,2]);
    assert.deepEqual(f.prices,[[id(1)]]);
    assert.equal(report.attempt.mapping[classification],1);
    assert.deepEqual(report.attempt.gaps,["mapping_incomplete"]);
    assert.deepEqual([report.baseline,report.entries[0].purchaseBlocked,official(run).mode],[null,true,"no_official"]);
  }
});

test("library gaps cannot turn an unconfirmed absence into a negative ownership result",async()=>{
  const f=fixture({wishes:[1,2],library:[3,4,5],wait:[{id:id(6)}],collection:[{id:id(2)}],
    responses:{mapping:{"app/1":id(1),"app/2":id(2),"app/3":id(1),"app/4":null,"app/5":"bad"}}});
  const run=await f.collect(),report=attempt(run);
  assert.deepEqual(run.diagnostics.mapping.library,{requested:3,mapped:1,unmapped:1,missing:0,invalid:1,failed:0,skipped:0});
  assert.deepEqual([run.ownership.unresolvedLibrary,run.ownership.evidence.get(id(6)).inSteam],[2,null]);
  assert.equal(report.attempt.mapping.requested,2);
  assert.deepEqual(report.games.map(g=>g.ownership),["owned","owned","unknown"]);
  assert.deepEqual(report.attempt.gaps,["ownership_unknown"]);
  assert.deepEqual(f.prices,[[id(1),id(2),id(6)]]);
  assert(report.entries.every(e=>e.purchaseBlocked));
});

test("copies, overlap and explicit subscription evidence stay separate from service catalogs",async()=>{
  const copies=[
    {id:1,game:{id:id(1).toUpperCase()},redeemed:false},{id:1,game:{id:id(1)},redeemed:false},
    {id:2,game:{id:id(1)},redeemed:false},{game:{id:id(2)},redeemed:false},
    {game:{id:id(2)},redeemed:true}
  ];
  const f=fixture({wishes:sequence(4),library:[2],collection:[{id:id(2)}],copies,
    wait:[{id:id(4),subscriptions:[{name:"Regional catalog"}]}]});
  const run=await f.collect({subscriptions:{account:revision,gameIds:[id(3).toUpperCase(),id(2)]}});
  const report=official(run,[run]);
  assert.deepEqual(report.games.map(g=>g.ownership),["unredeemed","owned","subscription","unowned"]);
  assert.equal(run.ownership.evidence.get(id(1)).unredeemedCopies,2);
  assert.deepEqual(run.ownership.evidence.get(id(2)),{inSteam:true,inCollection:true,subscription:true,
    unredeemedCopies:1,redeemedCopy:true});
  assert.equal(run.ownership.evidence.get(id(4)).subscription,null);
  assert.deepEqual(report.entries.map(e=>e.purchaseBlocked),[true,true,true,false]);
  assert.equal(f.calls.filter(v=>v==="copies").length,1);
  const wrong=fixture();
  await assert.rejects(wrong.collect({subscriptions:{account:"other",gameIds:[id(1)]}}),/subscription evidence/);
  assert.deepEqual(wrong.calls,[]);
});

test("an uncertain copy status affects one game, not every verified expiry, and cannot establish a zero",async()=>{
  const f=fixture({wishes:[1,2,3,4],copies:[{game:{id:id(2)},redeemed:"false"},
    {game:{id:id(3)},redeemed:true},{game:{id:id(4)},redeemed:false},{game:{id:id(4)}}],
    responses:{prices:keys=>keys.map(id=>({id,deals:[deal(1,25,{expiry:iso(reportAt+hour)})]}))}});
  const run=await f.collect(),report=attempt(run);
  assert.equal(run.ownership.complete,true);
  assert.deepEqual(report.games.map(g=>g.ownership),["unowned","unknown","unknown","unredeemed"]);
  assert.equal(run.ownership.evidence.get(id(2)).unredeemedCopies,null);
  assert.equal(run.ownership.evidence.get(id(4)).copiesIncomplete,true);
  assert.equal(run.ownership.evidence.get(id(4)).unredeemedCopies,1);
  assert.deepEqual([report.mode,report.counts.expiring24,report.entries[0].gameId],["incomplete",1,id(1)]);
  assert(report.entries.every(e=>e.purchaseBlocked));
  assert.equal(official(run).selected,null);
});

test("failed or unidentified ownership sources never establish an empty library or an unowned game",async()=>{
  for(const responses of [
    {library:{response:{game_count:1,games:[]}}},{library:{response:{game_count:0,games:null}}},
    {collection:[{gameId:"broken",id:id(1)}]},{collection:null},{copies:null},
    {copies:[{game:{id:"broken"},redeemed:false}]},
    {copies:[{id:1,game:{id:id(1)},redeemed:true},{id:1,game:{id:id(2)},redeemed:true}]},
    {copies:[{id:1,game:{id:id(1)},redeemed:true},{id:1,game:{id:id(1)},redeemed:false}]},
    {copies:new Response("private-note",{status:503})}
  ]){
    const f=fixture({wishes:[1],responses}),run=await f.collect(),report=attempt(run);
    assert.equal(run.ownership.complete,false);
    assert.deepEqual([run.status,report.mode,official(run).mode,report.counts.offers],["failed","failed","no_official",0]);
    assert.equal(report.attempt.ownershipComplete,false);
    assert.deepEqual([f.mappings,f.prices],[[],[]]);
    assert.doesNotMatch(JSON.stringify(run.diagnostics),/private/);
  }
});

test("malformed IDs, missing pages, advertised truncation and unexpected cursors fail closed",async()=>{
  for(const responses of [
    {wishes:{response:{}}},{wishes:{response:{items:[],total_count:1}}},
    {wishes:{response:{items:[{appid:0}]}}},{wishes:{response:{items:[],steamid:"other"}}},
    {wishes:{response:{items:[],nextOffset:0}}},{library:{response:{games:[],has_more:true}}},
    {wishes:Response.json({response:{items:[]}},{headers:{"X-Total-Count":"1"}})},
    {wait:Response.json([],{headers:{"X-Total-Count":"3"}})},
    {collection:Response.json([],{headers:{"Content-Range":"items 0-0/2"}})},
    {wait:{games:[],nextOffset:1}},{wait:[{id:id(1),game:{id:id(2)}}]},{wait:[{title:"same"}]},
    {wait:[{gameId:id(1),game:{}}]},{wait:[{id:"bad"}]},
    {wait:new Response("[]",{status:206})},{wait:Response.json([],{headers:{Link:'<https://private.invalid>; rel="next"'}})},
    {wait:new Response(null,{status:204})}
  ]){
    const f=fixture({wishes:[1],responses}),run=await f.collect();
    assert.equal(official(run).mode,"no_official");
    assert.deepEqual([run.status,run.list.complete,f.mappings,f.prices],["failed",false,[],[]]);
    assert.doesNotMatch(JSON.stringify(run),/private|https?:/);
  }
});

test("a restart rejects the whole attempt and the next run starts from fresh lists",async()=>{
  for(const responses of [{wishes:{response:{items:[],restartRequired:true}}},
    {wait:{restartRequired:true,games:[],nextOffset:null}},{mapping:{restartRequired:true}},
    {prices:{restartRequired:true}}]){
    const run=await fixture({wishes:[1],responses}).collect();
    assert.deepEqual([run.restartRequired,run.list,run.mapping,run.prices],[true,{complete:false},undefined,undefined]);
    const fresh=await fixture({wishes:[2]}).collect();
    const result=official(fresh,[run,fresh]);
    assert.deepEqual(result.games.map(g=>g.gameId),[id(2)]);
    assert.equal(result.selected.complete,true);
  }
});

test("same scope and item terms guard still applies to a partial integrated scan",async()=>{
  const yesterday=await fixture({now:at-day,wishes:[1,2],responses:{
    prices:keys=>keys.map(id=>({id,deals:[deal(1,50,{license:"permanent"})]}))
  }}).collect();
  for(const gap of ["missing","unknown","mapping"]){
    const run=await fixture({wishes:[1,2],copies:gap==="unknown"?[{game:{id:id(2)}}]:[],
      responses:{prices:keys=>keys.filter(k=>gap!=="missing"||k!==id(2)).map(id=>({
        id,deals:[deal(1,25,{expiry:iso(reportAt+hour)})]})),
      mapping:{"app/1":id(1),"app/2":gap==="mapping"?null:id(2)}}}).collect();
    const report=attempt(run,yesterday);
    assert.deepEqual([report.mode,report.baseline,report.counts.expiring24,report.counts.changedGames],
      ["incomplete",null,0,0]);
    const a=report.entries.find(e=>e.gameId===id(1));
    assert.deepEqual([a.urgency,a.ineligibleReason,a.purchaseBlocked],["24h","terms_unknown",true]);
    assert.equal(official(run,[yesterday]).selected,null);
  }
});

test("raw received deal counts include quarantined rows without promoting them to complete prices",async()=>{
  const duplicate={id:id(1),deals:[deal(1),deal(1)]};
  const run=await fixture({wishes:[1,2],responses:{prices:[duplicate,duplicate,{id:id(2),deals:[deal(2)]}]}}).collect();
  assert.deepEqual([run.prices.batches[0].rawOffers,run.prices.coverage.validOffers],[5,1]);
  assert.equal(run.prices.pricesComplete,false);
  assert.equal(official(run).mode,"no_official");
  assert.equal(attempt(run).entries[0].purchaseBlocked,true);
});

test("one mapping response feeds legacy callers, cached hits and detailed evidence without changing invalid counts",async()=>{
  const cache=dealCache(),evidence=new Map(),invalid=new Set(),posts=[];
  await cache.write("mapping",[[1,id(1).toUpperCase()]],at+day);
  const stats={mappingHits:0,mappingMisses:0};
  const api=itadClient(env,async(url,{body})=>{
    posts.push(JSON.parse(body));
    return Response.json({"app/2":null,"app/3":false,"app/5":id(5).toUpperCase()});
  });
  const result=await lookup(sequence(5),api,{cache,evidence,invalid,stats});
  assert.deepEqual(posts,[["app/2","app/3","app/4","app/5"]]);
  assert.deepEqual([...result],[[1,id(1)],[5,id(5)]]);
  assert.deepEqual([...invalid],[3]);
  assert.deepEqual([...evidence],[[1,id(1)],[2,null],[3,"invalid"],[4,"missing"],[5,id(5)]]);
  assert.deepEqual(stats,{mappingHits:1,mappingMisses:4});
  assert.deepEqual((await cache.read("mapping")).value,[...result]);
});

test("a scoped cache saves mapping requests only, rechecks live ownership and expires at the injected boundary",async()=>{
  const cache=dealCache(),first=await fixture({wishes:[1]}).collect({cache});
  const second=fixture({wishes:[1,2],library:[1],now:at+hour});
  const secondRun=await second.collect({cache});
  assert.equal(first.ownership.byGame.get(id(1)),"unowned");
  assert.equal(secondRun.ownership.byGame.get(id(1)),"owned");
  assert.deepEqual(second.mappings,[["app/2"]]);
  assert.deepEqual(second.prices,[[id(1),id(2)]]);
  const warm=await fixture({wishes:[1,2],now:at+2*hour}).collect({cache});
  const cold=await fixture({wishes:[1,2],now:at+6*hour}).collect({cache});
  assert.deepEqual([count(first),count(secondRun),count(warm),count(cold)],[7,7,6,7]);
  assert.deepEqual([warm.diagnostics.performance.mappingHits,cold.diagnostics.performance.mappingMisses],[2,2]);
  assert.equal(warm.ownership.byGame.get(id(1)),"unowned");
});

test("an invalid mapping closes admission and distinguishes failed, completed and unsent apps",async()=>{
  const f=fixture({wishes:sequence(1001),responses:{mapping:async keys=>{
    if(keys[0]==="app/1")return {"app/1001":id(1)};
    await tick();
    return Object.fromEntries(keys.map(k=>[k,id(1)]));
  }}});
  const run=await f.collect();
  assert.deepEqual(sizes(f.mappings),[500,500]);
  assert.equal(run.diagnostics.error.stage,"mapping");
  assert.deepEqual(run.list.appIds,sequence(1001));
  assert.equal(run.mapping.size,500);
  assert.equal(attempt(run).attempt.listComplete,true);
  assert.deepEqual(run.diagnostics.mapping.wishlist,{requested:1001,mapped:500,failed:500,skipped:1,
    missing:0,unmapped:0,invalid:0});
  assert.deepEqual([run.status,count(run),run.diagnostics.performance.failedRequests,f.prices.length],["failed",7,0,0]);
});

test("500/501 mapping and 200/201 price boundaries use the unique union and deterministic batches",async()=>{
  for(const n of [200,201,500,501]){
    const apps=sequence(n),f=fixture({wishes:[n,...apps.slice().reverse()],library:[n]});
    const run=await f.collect();
    assert.deepEqual(f.mappings.flat(),apps.map(n=>"app/"+n));
    assert.deepEqual(f.prices.flat(),apps.map(id));
    assert.deepEqual(sizes(f.mappings),n>500?[500,1]:[n]);
    assert.deepEqual(sizes(f.prices),n<=200?[200]:n<=400?[200,1]:[200,200,n-400]);
    assert.equal(count(run),5+Math.ceil(n/500)+Math.ceil(n/200));
    assert.equal(official(run,[run]).selected.expectedGames,n);
  }
});

test("930 games and 4180 offers per day take five price POSTs, two mapping POSTs and five list reads",async t=>{
  const apps=sequence(930);
  async function round(today){
    const completed=[];
    const f=fixture({now:today?at:at-day,wishes:apps.slice().reverse(),wait:[{id:id(930)}],responses:{
      mapping:async keys=>{
        if(keys[0]==="app/1")await tick();
        return Object.fromEntries(keys.map(k=>[k,id(Number(k.slice(4)))]));
      },
      prices:async ids=>{
        if(ids[0]===id(today?1:201))await tick();
        completed.push(ids[0]);
        return ids.map(key=>{
          const n=Number(key.slice(-12));
          const deals=sequence(n<=460?5:4).map(shop=>deal(shop,10+shop-(today&&n===930&&shop===4?1:0)));
          return {id:key,deals:deals.reverse()};
        }).reverse();
      }
    }});
    const run=await f.collect();
    assert.deepEqual(sizes(f.mappings),[500,430]);
    assert.deepEqual(sizes(f.prices),[200,200,200,200,130]);
    assert.deepEqual(f.prices.flat(),apps.map(id));
    assert.equal(completed[0],id(today?201:1));
    assert.deepEqual(run.prices.games.map(g=>g.gameId),apps.map(id));
    assert.deepEqual(run.prices.batches.map(b=>b.rawOffers),[1000,1000,860,800,520]);
    assert.deepEqual([run.prices.coverage.validOffers,count(run),f.peak],[4180,12,2]);
    t.diagnostic(JSON.stringify({mapping:sizes(f.mappings),prices:sizes(f.prices),requests:count(run),peak:f.peak,
      games:run.prices.games.length,raw:run.prices.coverage.validOffers}));
    return run;
  }
  const before=await round(false),today=await round(true),report=official(today,[before,today]);
  assert.deepEqual([report.mode,report.counts.games,report.counts.offers,report.counts.compressed],["adjacent",930,4180,4179]);
  const [entry]=report.entries;
  assert.deepEqual([entry.gameId,entry.offer.shopId,entry.deltaMinor],[id(930),4,-100]);
  assert.equal(report.games.at(-1).lowest.deltaMinor,0);
});

test("maximum-size scans fit the data request budget and an excessive list cannot be silently sliced",async()=>{
  const f=fixture({wishes:sequence(2000),library:sequence(10000)});
  const run=await f.collect();
  assert.deepEqual([f.mappings.length,f.prices.length,count(run),run.prices.games.length],[20,10,35,2000]);
  assert.equal(run.ownership.byGame.get(id(2000)),"owned");
  for(const [n,expected] of [[2001,10],[10001,5]]){
    const client=fixture({wishes:sequence(n)});
    const over=await client.collect();
    assert.deepEqual([over.status,count(over),client.prices.length,official(over).mode],["failed",expected,0,"no_official"]);
  }
});

function authorization({exchange,write}={}){
  const events=[];
  let token={access:"expired",refresh:"refresh"};
  const store={
    async read(){return token;},
    async write(next){
      events.push("write");
      await write?.();
      token=next;
    },
    async lock(job){
      events.push("lock");
      try{return await job();}finally{events.push("unlock");}
    }
  };
  const getAccess=tokenProvider({ITAD_CLIENT_ID:"client",ITAD_CLIENT_SECRET:"private-secret"},store,async()=>{
    events.push("exchange");
    const response=await exchange?.();
    return response??Response.json({access_token:"fresh",refresh_token:"rotated"});
  },()=>at);
  return {events,auth:{getAccess}};
}
const unauthorized=()=>new Response(null,{status:401});
const limited=(after="31")=>new Response("private-body",{status:429,headers:{"Retry-After":after}});
const privateList=(_,init)=>init.headers.Authorization==="Bearer fresh"?[]:unauthorized();
const metrics=run=>{
  const {requests,failedRequests,retries}=run.diagnostics.performance;
  return [requests,failedRequests,retries];
};

test("concurrent private 401s share a real tokenProvider exchange and the copies request reuses the new token",async()=>{
  const {auth,events}=authorization({exchange:tick});
  const f=fixture({auth,wishes:[1],responses:{wait:privateList,collection:privateList,copies:privateList}});
  const run=await f.collect();
  assert.equal(official(run,[run]).selected.complete,true);
  assert.deepEqual(metrics(run),[9,2,2]);
  assert.deepEqual(events,["lock","exchange","write","unlock"]);
  assert.equal(f.calls.filter(k=>k==="copies").length,1);
  assert.equal(f.peak,2);
});

test("a 429 during refresh drains writeback and unlock before returning final counters and suppresses later work",async()=>{
  const pending=Promise.withResolvers(),writing=Promise.withResolvers();
  const {auth,events}=authorization({write:()=>{writing.resolve();return pending.promise;}});
  const f=fixture({auth,wishes:[1],responses:{wait:unauthorized,collection:async()=>{
    await writing.promise;
    return limited(new Date(at+17000).toUTCString());
  }}});
  let settled=false;
  const result=f.collect().finally(()=>{settled=true;});
  await writing.promise;
  await tick();
  const early=settled;
  pending.resolve();
  const run=await result;
  assert.equal(early,false);
  assert.deepEqual(events,["lock","exchange","write","unlock"]);
  assert.deepEqual(metrics(run),[4,2,0]);
  assert.deepEqual(run.diagnostics.error,{stage:"lists",code:"http",route:paths.collection,status:429,retryAfterSeconds:17});
  const after=JSON.stringify(run.diagnostics);
  assert.doesNotMatch(after,/private|synthetic|expired|rotated|https?:/);
  await tick();
  assert.equal(JSON.stringify(run.diagnostics),after);
  assert.deepEqual(f.calls,["wishes","library","wait","collection"]);
  assert.equal(official(run).mode,"no_official");
});

test("a late 401 cannot bypass a 429, and a simultaneous independent scan is unaffected",async()=>{
  const {auth,events}=authorization();
  const f=fixture({auth,wishes:[1],responses:{wait:async()=>{await tick();return unauthorized();},collection:()=>limited()}});
  const [failed,normal]=await Promise.all([f.collect(),fixture({wishes:[2]}).collect()]);
  assert.deepEqual(events,[]);
  assert.equal(failed.diagnostics.error.retryAfterSeconds,31);
  assert.deepEqual(metrics(failed),[4,2,0]);
  assert.deepEqual(metrics(normal),[7,0,0]);
  assert.equal(official(normal,[normal]).selected.complete,true);
});

test("OAuth throttling and failed token writes end the run with release and safe diagnostics",async()=>{
  for(const throttled of [true,false]){
    const {auth,events}=authorization(throttled?{exchange:()=>limited("90")}:
      {write:()=>{throw Error("private failure https://example.invalid/?key=secret");}});
    const f=fixture({auth,wishes:[1],responses:{wait:privateList,collection:privateList}});
    const run=await f.collect();
    assert.deepEqual(events,throttled?["lock","exchange","unlock"]:["lock","exchange","write","unlock"]);
    assert.equal(run.status,"failed");
    assert.deepEqual(metrics(run),[4,2,0]);
    if(throttled)assert.deepEqual(run.diagnostics.error,
      {stage:"lists",route:"/oauth/token/",code:"http",status:429,retryAfterSeconds:90});
    assert.doesNotMatch(JSON.stringify(run.diagnostics),/private|secret|https?:|expired|rotated|synthetic/);
  }
});

test("Steam and mapping throttles stop admission, preserving only the route and bounded wait",async()=>{
  for(const source of ["wishes","mapping"]){
    const f=fixture({wishes:sequence(1001),responses:{[source]:()=>limited("9999999")}});
    const run=await f.collect(),error=run.diagnostics.error;
    assert.deepEqual([error.status,error.route,error.retryAfterSeconds],[429,paths[source],86400]);
    assert.deepEqual(metrics(run),source==="wishes"?[2,1,0]:[7,2,0]);
    assert.doesNotMatch(JSON.stringify(run.diagnostics),/private|7656119|https?:/);
    assert.equal(f.prices.length,0);
  }
});

test("a price 429 leaves the successful sibling visible, drains both slots and does not spend a third request",async t=>{
  const f=fixture({wishes:sequence(930),responses:{prices:async keys=>{
    if(keys[0]===id(1))return limited("45");
    await tick();
    return keys.map(id=>({id,deals:[deal(1,25,{expiry:iso(reportAt+hour)})]}));
  }}});
  const run=await f.collect(),report=attempt(run);
  assert.deepEqual(metrics(run),[9,1,0]);
  assert.deepEqual(run.diagnostics.error,{stage:"prices",code:"http",route:paths.prices,status:429,retryAfterSeconds:45});
  assert.deepEqual(sizes(f.prices),[200,200]);
  assert.deepEqual(run.prices.batches.map(b=>b.status),["failed","complete","not_started","not_started","not_started"]);
  const c=run.prices.coverage;
  assert.deepEqual([c.receivedGames,c.failedGames,c.skippedGames],[200,200,530]);
  assert.deepEqual([report.mode,report.counts.offers,report.counts.expiring24,official(run).mode],["failed",200,0,"no_official"]);
  assert(report.entries.every(e=>e.purchaseBlocked));
  t.diagnostic(JSON.stringify({requests:count(run),prices:sizes(f.prices),received:c.receivedGames,
    failed:c.failedGames,skipped:c.skippedGames,mode:report.mode,retryAfterSeconds:run.diagnostics.error.retryAfterSeconds}));
});

test("an account switch before dispatch, cache write, 401 handling or publication rejects all private results",async()=>{
  for(const when of ["lists","mapping","before_refresh","prices"]){
    let account=revision,writes=0;
    const {auth,events}=authorization();
    const switchAccount=value=>{account="switched";return value;};
    const responses={
      lists:{wishes:()=>switchAccount({response:{items:[]}})},
      mapping:{mapping:()=>switchAccount({"app/1":id(1)})},
      before_refresh:{wait:()=>switchAccount(unauthorized())},
      prices:{prices:()=>switchAccount([{id:id(1),deals:[deal(1)]}])}
    }[when];
    const f=fixture({wishes:[1],responses,auth});
    await assert.rejects(f.collect({account:()=>account,cache:{read:()=>null,write:()=>{writes++;}}}),
      {message:"Snapshot account changed"});
    assert.equal(f.active,0);
    assert.deepEqual(events,[]);
    assert.equal(writes,when==="prices"?1:0);
    assert.equal(f.prices.length,when==="prices"?1:0);
  }
});

test("start, individual source reads, price sample, final receipt and report have distinct times",async()=>{
  let time=at;
  const f=fixture({wishes:[1],responses:{prices:keys=>keys.map(id=>({id,deals:[
    deal(1,25,{expiry:iso(reportAt)}),deal(2,24,{expiry:iso(reportAt+1)}),
    deal(3,23,{expiry:iso(reportAt+24*hour)}),deal(4,22,{expiry:iso(reportAt+48*hour)})]}))}});
  const run=await f.collect({clock:()=>time++});
  const result=official(run,[run]);
  const times=[run.startedAt,run.diagnostics.sources.wishlist.observedAt,run.diagnostics.mapping.observedAt,
    run.prices.observedAt,run.prices.batches[0].receivedAt,run.finishedAt,result.reportAt];
  assert.equal(new Set(times).size,times.length);
  assert.deepEqual(times,[...times].sort());
  const ended=result.entries.find(e=>e.offer.shopId===1);
  assert.deepEqual([ended.state,ended.reminder,ended.purchaseBlocked],["expired_since_sample",null,true]);
  assert.deepEqual([result.counts.expiring24,result.counts.expiring48],[2,1]);
});

test("an in-flight response across Beijing midnight cannot create a record for either day",async()=>{
  let time=Date.parse("2036-03-01T23:59:59.999+08:00");
  const f=fixture({wishes:[1],responses:{prices:ids=>{
    time++;
    return ids.map(id=>({id,deals:[deal(1)]}));
  }}});
  const run=await f.collect({clock:()=>time});
  assert.equal(run.finishedAt,iso(time));
  const result=compareSnapshots(run,[],{reportAt:time,view:"official"});
  assert.deepEqual([result.reportAt,result.attempt.date,result.mode,result.attempt.gaps],
    ["2036-03-01T16:00:00.000Z","2036-03-01","no_official",["cross_midnight"]]);
  assert.equal(compareSnapshots(run,[],{reportAt:time-1,view:"official"}).mode,"no_official");
});

test("official reports keep today's first complete record, even across newer held, partial and failed attempts",async()=>{
  const yesterday=await fixture({now:at-day,wishes:[1]}).collect();
  const first=await fixture({wishes:[1]}).collect();
  const held=await fixture({now:at+1,wishes:[1],library:[1]}).collect();
  const partial=await fixture({now:at+2,wishes:[1],responses:{prices:[]}}).collect();
  const failed=await fixture({now:at+3,wishes:[1],responses:{copies:()=>limited()}}).collect();
  const history=[partial,held,failed,first,yesterday];
  for(const [current,state] of [[held,"complete"],[partial,"incomplete"],[failed,"failed"]]){
    const result=official(current,history);
    assert.deepEqual([result.mode,result.selected.startedAt,result.attempt.state,result.entries[0].unchangedDays],
      ["adjacent",first.startedAt,state,2]);
    assert.equal(result.games[0].ownership,"unowned");
    assert(attempt(current,...history).entries.every(e=>e.purchaseBlocked));
  }
  assert.equal(attempt(held,...history).games[0].ownership,"owned");
  const switched=await fixture({wishes:[1]}).collect({account:()=>"other"});
  assert.equal(official(switched,[...history,switched]).mode,"scope_mismatch");
});

test("a cheaper observation with inactive history cannot replace a verified alternative",async()=>{
  const priceRow=yesterday=>[{id:id(1),deals:[
    deal(1,25,{productId:"sku",expiry:iso(reportAt+hour)}),
    deal(2,20,{productId:"sku",expiry:iso(yesterday?at-day:reportAt+day)}),
    deal(3,22,{productId:"sku",expiry:iso(reportAt+day)})
  ]}];
  const yesterday=await fixture({now:at-day,wishes:[1],responses:{prices:priceRow(true)}}).collect();
  const today=await fixture({wishes:[1],responses:{prices:priceRow(false)}}).collect();
  const report=official(today,[yesterday,today]),a=report.entries.find(e=>e.offer.shopId===1);
  assert.deepEqual(a.lowerObservation,{shopId:2,priceMinor:2000,reason:"previous_inactive",purchaseBlocked:true});
  assert.deepEqual([a.alternative.shopId,a.alternative.priceMinor],[3,2200]);
  assert.deepEqual([report.games[0].lowest.currentMinor,report.games[0].applicableLowest.currentMinor],[2000,2200]);
});

test("the collector has no implicit fetch, clock or account",async()=>{
  const options={request:()=>assert.fail("unexpected request"),clock:()=>at,account:()=>revision};
  for(const key of Object.keys(options))await assert.rejects(collectSnapshot(env,{...options,[key]:undefined}),/Invalid arguments/);
  await assert.rejects(collectSnapshot(env,{...options,account:()=>""}),/Missing snapshot account/);
});

test("a simulated past clock controls mapping TTL independently of the machine clock",async()=>{
  const now=Date.parse("2015-01-01T00:00:00Z"),cache=dealCache();
  for(const [delta,requests] of [[0,7],[6*hour-1,6],[6*hour,7]]){
    const run=await fixture({now:now+delta,wishes:[1]}).collect({cache});
    assert.equal(count(run),requests);
    assert.equal(run.mapping.get(1),id(1));
  }
});

test("an invalid or unavailable optional mapping cache cannot supply false ownership or cancel a good scan",async()=>{
  for(const read of [()=>{throw Error("private");},()=>({expires:at+day,value:[[1,id(2)],[1,id(3)]]}),
    ()=>({expires:at+day,value:[null]})]){
    const cache={read,write(){throw Error("private");}};
    const client=fixture({wishes:[1],library:[2]});
    const run=await client.collect({cache});
    assert.deepEqual(client.mappings,[["app/1","app/2"]]);
    assert.equal(official(run,[run]).games[0].ownership,"unowned");
    const {cacheReadErrors,cacheWriteErrors}=run.diagnostics.performance;
    assert.deepEqual([cacheReadErrors,cacheWriteErrors],[1,1]);
    assert.doesNotMatch(JSON.stringify(run.diagnostics),/private/);
  }
});

// All five endpoints are whole-list sources. Links are evidence only.
// A comma or semicolon inside the target or quoted parameter is data.
test("a next relation in any position blocks every list, including a would-be empty wishlist",async()=>{
  const bodies={wishes:{response:{items:[]}},library:{response:{game_count:0}},wait:[],collection:[],copies:[]};
  for(const [source,body] of Object.entries(bodies)){
    for(const link of [
      '<https://pages.invalid/p?a=b,c>; rel="alternate NeXt last"',
      '<p>; title="a,b; \\"not the end\\""; rel="next alternate"',
      '<p>; rel=prev, <q,r>; title="a;b,c"; ReL = "alternate next"',
      '<p>; rel="next-page", <q>; rel=NEXT'
    ]){
      const f=fixture({wishes:[1],responses:{[source]:Response.json(body,{headers:{Link:link}})}});
      const run=await f.collect(),result=official(run);
      assert.deepEqual([run.status,result.selected,attempt(run).entries,f.mappings,f.prices],
        ["failed",null,[],[],[]],source+" "+link);
      assert.doesNotMatch(JSON.stringify(run.diagnostics),/pages\.invalid|private/);
    }
  }
});

test("link targets, quoted titles, escaped quotes and unrelated tokens do not signal pagination",async()=>{
  for(const link of [
    undefined,'<p>; rel=prev','<p?rel=next>; rel="prev"',
    '<p,a;rel=next>; title="the words rel=next, here"; rel="alternate prev"',
    '<p>; title="a, \\"quoted\\"; rel=\\"next\\""; rel=prev, <q>; rel=last',
    '<p>; my-rel=next; title="rel=next"; rel="next-page prev"',
    '<p>; rel="https://example.invalid/next"; title="a,b"'
  ]){
    const headers=link?{Link:link}:{};
    const f=fixture({wishes:[1],responses:{copies:Response.json([],{headers})}});
    const run=await f.collect();
    assert.equal(official(run).selected?.complete,true,link);
    assert.equal(count(run),7);
  }
});

test("multiple Link fields are parsed together, and broken delimiters cannot establish a whole table",async()=>{
  for(const values of [
    ['<p>; title="comma, rel=next"; rel="prev"','<q>; rel="up next"'],
    ['<p>; rel="prev", <broken'],['<p>; title="unterminated; rel=next']
  ]){
    const headers=new Headers();
    for(const value of values)headers.append("Link",value);
    const f=fixture({wishes:[1],responses:{wait:Response.json([],{headers})}});
    const run=await f.collect();
    assert.deepEqual([run.status,official(run).selected,f.prices.length],["failed",null,0]);
  }
});

// Synthetic defensive probes, not claims about Steam's current wire format.
function steamEnvelope(source,fields,nested){
  const data=source==="wishes"?{items:[]}:{game_count:0,games:[]};
  return nested?{response:{...data,...fields}}:{...fields,response:data};
}

test("synthetic Steam next_offset and next_page_token markers cannot certify a complete empty list",async()=>{
  for(const source of ["wishes","library"])for(const nested of [true,false]){
    for(const marker of [{next_offset:1},{next_offset:0},{next_page_token:"more"},
      {next_offset:-1},{next_offset:{}},{next_page_token:[]},{next_page_token:42}]){
      const f=fixture({wishes:[1],responses:{[source]:steamEnvelope(source,marker,nested)}});
      const run=await f.collect();
      assert.deepEqual([run.status,official(run).selected,run.ownership.complete,f.mappings.length],
        ["failed",null,false,0],JSON.stringify({source,nested,marker}));
    }
    for(const end of [{},{next_offset:null,next_page_token:null},{next_page_token:""}]){
      const run=await fixture({responses:{[source]:steamEnvelope(source,end,nested)}}).collect();
      assert.equal(official(run).selected?.state,"empty");
    }
  }
});

test("explicit Steam failures take precedence over empty items, games or zero counts",async()=>{
  for(const source of ["wishes","library"])for(const nested of [true,false]){
    for(const marker of [{success:false},{success:0},{ok:false},{ok:0},{failed:true},{status:"error"},{status:403},
      {error:"private-failure"},{errors:["private-failure"]},{eresult:15}]){
      const f=fixture({wishes:[1],responses:{[source]:steamEnvelope(source,marker,nested)}});
      const run=await f.collect();
      assert.deepEqual([run.status,official(run).selected,run.ownership.complete,f.prices.length],
        ["failed",null,false,0],JSON.stringify({source,nested,marker}));
      assert.doesNotMatch(JSON.stringify(run.diagnostics),/private-failure/);
    }
  }
  const ok={success:true,ok:true,error:null,errors:[],eresult:1};
  const run=await fixture({responses:{library:steamEnvelope("library",ok,true)}}).collect();
  assert.equal(official(run).selected?.state,"empty");
});

// Synchronize the two failing requests before releasing either one. For
// prices, a successful first batch opens the slot for the third request.
const serverError=()=>new Response("private-failure",{status:500});
const restart=()=>({restartRequired:true,nextOffset:200,games:[id(1)]});
async function collide(stage,first,second,reverse=false){
  const together=Promise.withResolvers();
  let arrivals=0;
  async function respond(index){
    if(++arrivals===2)together.resolve();
    await together.promise;
    if(index===Number(reverse))return first();
    await tick();
    return second();
  }
  const responses={
    steam:{wishes:()=>respond(0),library:()=>respond(1)},
    lists:{wait:()=>respond(0),collection:()=>respond(1)},
    mapping:{mapping:keys=>respond(keys[0]==="app/1"?0:1)},
    prices:{prices:keys=>keys[0]===id(1)?keys.map(id=>({id,deals:[deal(1)]})):respond(keys[0]===id(201)?0:1)}
  }[stage];
  const f=fixture({wishes:sequence(stage==="prices"?601:stage==="mapping"?1001:1),responses});
  const run=await f.collect(),expected={steam:2,lists:4,mapping:7,prices:10}[stage];
  assert.equal(count(run),expected);
  assert.equal(f.calls.length,expected);
  assert.equal(arrivals,2);
  assert.equal(f.peak,2);
  assert.equal(run.status,"failed");
  assert.equal(official(run).selected,null);
  assert.doesNotMatch(JSON.stringify(run.diagnostics),/private|synthetic|7656119|ab000000|https?:/);
  const final=structuredClone(run.diagnostics);
  await tick();
  assert.deepEqual(run.diagnostics,final);
  return run;
}

for(const stage of ["steam","lists","mapping","prices"]){
  test(stage+" concurrency keeps the first error and discards every row on a restart in either order",async()=>{
    const invalidate=stage==="steam"?()=>({response:{...restart(),game_count:0,items:[]}}):restart;
    for(const reverse of [false,true])for(const late of [true,false]){
      const run=await collide(stage,late?serverError:invalidate,late?invalidate:serverError,reverse);
      const error=run.diagnostics.error;
      assert.deepEqual([error.status,error.code],[late?500:undefined,late?"http":"invalid_response"]);
      assert.deepEqual(metrics(run).slice(1),[1,0]);
      assert.equal(run.restartRequired,true);
      assert.deepEqual(Object.keys(run.diagnostics).sort().filter(k=>k!=="failedSource"),["error","performance"]);
      assert.deepEqual([run.restartRequired,run.list,run.mapping,run.ownership,run.prices,attempt(run).entries],
        [true,{complete:false},undefined,{complete:false},undefined,[]]);
      assert.equal(run.nextOffset,undefined);
    }
  });

  test(stage+" concurrency retains a late rate limit and the largest valid wait without replacing the first error",async()=>{
    const date=new Date(at+300000).toUTCString();
    for(const [first,second,status,firstWait,max] of [
      [serverError,()=>limited("300"),500,undefined,300],
      [()=>limited("25"),serverError,429,25,25],
      [()=>limited("25"),()=>limited(date),429,25,300],
      [()=>limited(date),()=>limited("25"),429,300,300],
      [()=>limited("0"),()=>limited("invalid"),429,0,0],
      [()=>limited("bad"),()=>limited("9999999"),429,undefined,86400],
      [serverError,()=>limited(new Date(at-1000).toUTCString()),500,undefined,undefined]
    ]){
      const run=await collide(stage,first,second,status===429);
      const {error,maxRetryAfterSeconds}=run.diagnostics;
      assert.deepEqual([error.status,error.retryAfterSeconds,maxRetryAfterSeconds],[status,firstWait,max]);
      assert.deepEqual(metrics(run).slice(1),[2,0]);
      assert.equal(run.restartRequired,undefined);
      if(stage==="prices")assert.equal(attempt(run).counts.offers,200);
    }
  });
}

test("a concurrent restart and throttle preserve both instructions and cannot affect another call",async()=>{
  const [a,b,success]=await Promise.all([
    collide("prices",()=>limited("42"),restart),
    collide("mapping",restart,()=>limited("130")),
    fixture({wishes:[1]}).collect()
  ]);
  assert.deepEqual([a.restartRequired,a.diagnostics.error.status,a.diagnostics.maxRetryAfterSeconds],[true,429,42]);
  assert.deepEqual([b.restartRequired,b.diagnostics.error.code,b.diagnostics.maxRetryAfterSeconds],[true,"invalid_response",130]);
  assert.deepEqual([a.prices,b.mapping,success.diagnostics.maxRetryAfterSeconds,success.restartRequired],
    Array(4).fill(undefined));
  assert.equal(official(success).selected.complete,true);
});

test("a late OAuth 429 still supplies the backoff after another list fails, through unlock",async()=>{
  const started=Promise.withResolvers(),exchange=Promise.withResolvers();
  const {auth,events}=authorization({exchange:()=>{started.resolve();return exchange.promise;}});
  const f=fixture({auth,wishes:[1],responses:{wait:unauthorized,collection:async()=>{
    await started.promise;
    return serverError();
  }}});
  let settled=false;
  const pending=f.collect().finally(()=>{settled=true;});
  await started.promise;
  await tick();
  const early=settled;
  exchange.resolve(limited("60"));
  const run=await pending;
  assert.equal(early,false);
  assert.deepEqual(events,["lock","exchange","unlock"]);
  assert.deepEqual(metrics(run),[4,2,0]);
  assert.deepEqual(run.diagnostics.error,{stage:"lists",route:paths.collection,code:"http",status:500});
  assert.equal(run.diagnostics.maxRetryAfterSeconds,60);
});

test("nested Steam restart survives an inconsistent count and discards all prior source totals",async()=>{
  const response=Response.json({response:{games:[],game_count:0,restartRequired:true}},
    {headers:{"X-Total-Count":"9"}});
  const f=fixture({wishes:[1],responses:{library:response}});
  const run=await f.collect();
  assert.deepEqual([run.restartRequired,run.list.complete,run.ownership.complete,run.prices],[true,false,false,undefined]);
  assert.equal(run.diagnostics.sources,undefined);
  assert.equal(run.diagnostics.performance.requests,f.calls.length);
  assert.equal(official(run).selected,null);
});

test("a partial collection suppresses only the offer missing a known ID and retains a sibling expiry",async()=>{
  const ending={expiry:iso(reportAt+hour)};
  const yesterday=await fixture({now:at-day,wishes:[1,2,3],responses:{
    prices:keys=>keys.map(key=>({id:key,deals:[deal(1,50,key===id(1)?{productId:"item"}:{})]}))
  }}).collect();
  for(const gap of ["mapping","owner","price"]){
    const f=fixture({wishes:[1,2,3],copies:gap==="owner"?[{game:{id:id(3)}}]:[],responses:{
      mapping:{"app/1":id(1),"app/2":id(2),"app/3":gap==="mapping"?null:id(3)},
      prices:keys=>keys.filter(k=>k!==id(3)||gap!=="price").map(key=>({id:key,deals:[deal(1,25,ending)]}))
    }});
    const today=await f.collect(),r=attempt(today,yesterday);
    assert.deepEqual([r.mode,r.baseline,r.counts.expiring24,r.counts.priceDrops],["incomplete",null,1,0]);
    const lost=r.entries.find(e=>e.gameId===id(1));
    assert.deepEqual([lost.urgency,lost.ineligibleReason,lost.reminder,lost.display],["24h","identity_unknown",null,"standard"]);
    assert.deepEqual([r.entries[0].gameId,r.entries[0].reminder],[id(2),"24h"]);
    assert(r.entries.every(e=>e.purchaseBlocked&&e.deltaMinor===null));
    assert.equal(official(today,[yesterday]).selected,null);
    assert.equal(count(today),7);
  }
});

const nextPage={headers:{Link:'<https://pages.invalid/2>; rel="alternate next"'}};
const fragments=[nextPage,{headers:{"Content-Range":"items 0-0/2"}},{status:206}];

function discardedRun(run){
  assert.equal(run.restartRequired,true);
  assert.deepEqual([run.status,run.list,run.ownership,run.mapping,run.prices],
    ["failed",{complete:false},{complete:false},undefined,undefined]);
  assert.deepEqual([run.diagnostics.sources,run.diagnostics.mapping,run.diagnostics.overlap],
    [undefined,undefined,undefined]);
  assert.deepEqual([attempt(run).entries,attempt(run).counts.games,official(run).selected],[[],0,null]);
}

// The first 200 prices have already succeeded. A failed last page alone
// leaves them visible for diagnosis, an explicit restart invalidates them.
async function lastPage(response){
  const f=fixture({wishes:sequence(201),responses:{prices:async keys=>{
    if(keys.length===200)return keys.map(id=>({id,deals:[deal(1)]}));
    await tick();
    return response;
  }}});
  const run=await f.collect();
  assert.deepEqual(sizes(f.prices),[200,1]);
  assert.equal(count(run),8);
  assert.equal(run.diagnostics.performance.retries,0);
  assert.equal(official(run).selected,null);
  assert.doesNotMatch(JSON.stringify(run.diagnostics),/private|pages\.invalid|https?:/);
  return run;
}

test("a multi-relation next page cannot hide an explicit restart even without an earlier failure",async()=>{
  for(const options of fragments){
    const body=Response.json(restart(),options);
    const run=await lastPage(body);
    discardedRun(run);
    assert.deepEqual(run.diagnostics.error,{stage:"prices",route:paths.prices,code:"invalid_response"});
    assert.deepEqual(metrics(run),[8,0,0]);
  }
});

for(const stage of ["steam","lists","mapping","prices"]){
  test(stage+" rejects partial data at once and joins a restart and a simultaneous HTTP error in either order",async()=>{
    for(const options of fragments)for(const late of [false,true]){
      const partial=()=>Response.json(stage==="steam"?{response:restart()}:restart(),options);
      const run=await collide(stage,late?serverError:partial,late?partial:serverError,late);
      discardedRun(run);
      assert.deepEqual([run.diagnostics.error.status,run.diagnostics.error.code],
        late?[500,"http"]:[undefined,"invalid_response"]);
      assert.deepEqual(metrics(run).slice(1),[1,0]);
    }
    for(const late of [true,false]){
      const partial=()=>Response.json(restart(),nextPage);
      const run=await collide(stage,late?limited:partial,late?partial:limited);
      discardedRun(run);
      assert.deepEqual([run.diagnostics.error.status,run.diagnostics.maxRetryAfterSeconds],[late?429:undefined,31]);
    }
    const busy=await collide(stage,()=>limited("11"),()=>limited("77"));
    assert.deepEqual([busy.diagnostics.error.retryAfterSeconds,busy.diagnostics.maxRetryAfterSeconds,
      busy.restartRequired,metrics(busy).slice(1)],[11,77,undefined,[2,0]]);
  });
}

test("a slow partial body closes the next slot before the sibling succeeds and consumes the signal once",async()=>{
  let reads=0;
  const response=new Response(new ReadableStream({async pull(controller){
    reads++;
    await tick();
    await tick();
    for(const text of ['{"restartReq','uired":true}'])controller.enqueue(new TextEncoder().encode(text));
    controller.close();
  }},{highWaterMark:0}),nextPage);
  const f=fixture({wishes:sequence(601),responses:{prices:async keys=>{
    if(keys[0]===id(1))return response;
    await tick();
    return keys.map(id=>({id,deals:[deal(1)]}));
  }}});
  const run=await f.collect();
  assert.deepEqual([reads,sizes(f.prices),metrics(run)],[1,[200,200],[9,0,0]]);
  discardedRun(run);
});

test("plain, malformed, oversized and failed transport bodies cannot fabricate a restart or publish partial prices",async()=>{
  const text=JSON.stringify(restart());
  for(const response of [
    Response.json([{id:id(201),deals:[deal(1)]}],nextPage),Response.json({restartRequired:"true"},nextPage),
    Response.json({response:restart()},nextPage),Response.json([restart()],nextPage),
    new Response(text.slice(0,-1),nextPage),new Response(text+"private-trailer",nextPage),
    new Response(new Uint8Array([0xff,...new TextEncoder().encode(text)]),nextPage),
    new Response(text,{status:206,headers:{"Content-Length":"1000000"}}),
    new Response(text+" ".repeat(32768),nextPage),
    new Response(new ReadableStream({start(controller){controller.error(Error("private-stream"));}}),nextPage),
    Response.json(restart(),{status:500,...nextPage}),Response.json(restart(),{status:429,...nextPage})
  ]){
    const run=await lastPage(response),view=attempt(run);
    assert.deepEqual([run.status,run.restartRequired,view.entries.length,view.counts.expiring24],
      ["failed",undefined,200,0]);
    assert(view.entries.every(e=>e.purchaseBlocked&&e.offer.priceMinor===2500));
    assert.equal(run.diagnostics.error.status,response.ok?undefined:response.status);
  }
});

test("non-successful responses and declared oversize are discarded without reading a body",async()=>{
  for(const options of [{status:429,...nextPage},{status:500,...nextPage},{status:206,headers:{"Content-Length":"32769"}}]){
    let pulls=0,cancels=0;
    const response=new Response(new ReadableStream({
      pull(controller){pulls++;controller.close();},
      cancel(){cancels++;throw Error("private-cancel");}
    },{highWaterMark:0}),options);
    const run=await lastPage(response);
    assert.deepEqual([pulls,cancels,run.restartRequired],[0,1,undefined]);
  }
});

test("empty chunks and a stalled prefix are bounded, cancellation failures cannot replace the first error",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for(const stall of [false,true]){
    let pulls=0,cancels=0;
    const requested=Promise.withResolvers();
    const body=new ReadableStream({
      pull(controller){
        if(++pulls===1)controller.enqueue(new TextEncoder().encode('{"restartRequired":true}'));
        else if(!stall)controller.enqueue(new Uint8Array());
        if(pulls>1_000)controller.close();
      },
      cancel(){cancels++;return Promise.reject(Error("private cancellation"));}
    },{highWaterMark:0});
    const f=fixture({wishes:[1],responses:{prices:()=>{
      requested.resolve();
      return new Response(body,nextPage);
    }}});
    const pending=f.collect();
    await requested.promise;
    await tick();
    t.mock.timers.tick(2000);
    const run=await pending;
    assert(pulls>0&&pulls<200);
    assert.deepEqual([cancels,run.restartRequired,run.diagnostics.error.code,metrics(run)],
      [1,undefined,"invalid_response",[7,0,0]]);
  }
});

test("an account switch while reading a partial response cannot return either account's attempt",async()=>{
  let account=revision;
  const body=new ReadableStream({pull(controller){
    account="different";
    controller.enqueue(new TextEncoder().encode(JSON.stringify(restart())));
    controller.close();
  }},{highWaterMark:0});
  const f=fixture({wishes:[1],responses:{prices:new Response(body,nextPage)}});
  await assert.rejects(f.collect({account:()=>account}),/Snapshot account changed/);
  assert.equal(f.prices.length,1);
});

test("an HTTP 202 empty Steam library cannot confirm that no games are owned",async()=>{
  const response=Response.json({response:{game_count:0}},{status:202});
  const f=fixture({wishes:[1],responses:{library:response}}),run=await f.collect();
  assert.deepEqual([run.status,run.ownership.complete,official(run).selected,f.prices.length],["failed",false,null,0]);
});

async function timedScan(start,finish,amount,{terms={},partial=false,owned=false}={}){
  let time=start;
  const f=fixture({wishes:partial?[1,2]:[1],library:owned?[1]:[],responses:{prices:()=>{
    time=finish;
    return [{id:id(1),deals:[deal(1,amount,{productId:"sku",...terms})]}];
  }}});
  const run=await f.collect({clock:()=>time});
  assert.deepEqual([run.prices.observedAt,run.finishedAt,count(run)],[iso(start),iso(finish),7]);
  return run;
}

for(const [label,sample,end] of [
  ["later sample finishing first",at+1000,at+2000],
  ["equal samples with different finishes",at,at+2000],
  ["equal finishes with different samples",at-1000,at+3000]
]){
  test("streaks follow the official record for overlapping scans: "+label,async()=>{
    const yesterday=await timedScan(at-day,at-day+100,25);
    const retry=await timedScan(at,at+3000,25);
    const winner=await timedScan(sample,end,40);
    for(const history of [[winner,yesterday],[yesterday,winner]]){
      const a=attempt(retry,...history),o=official(retry,history),entry=a.entries[0];
      assert.deepEqual([o.selected.observedAt,o.selected.finishedAt,o.entries[0].offer.priceMinor,
        o.entries[0].deltaMinor,o.entries[0].labels],[iso(sample),iso(end),4000,1500,["price_rise"]]);
      assert.deepEqual([a.selected.observedAt,entry.offer.priceMinor,entry.status,entry.reason,entry.unchangedDays,
        entry.display,a.counts.unchanged,a.counts.compressed],[iso(at),2500,"observed","different_official_observation",0,"standard",0,0]);
    }
    const same=await timedScan(sample,end,25);
    for(const r of [attempt(retry,same,yesterday),official(retry,[yesterday,same])])
      assert.deepEqual([r.entries[0].unchangedDays,r.counts.compressed],[2,1]);
    for(const opts of [{owned:true},{terms:{license:"permanent"}}]){
      const other=await timedScan(sample,end,25,opts),r=attempt(retry,yesterday,other);
      assert.deepEqual([r.entries[0].unchangedDays,r.counts.compressed],[0,0]);
    }
  });
}

test("three interleaved scans use the earliest completion and leave exact ties undecided",async()=>{
  const yesterday=await timedScan(at-day,at-day+100,25);
  const earliest=await timedScan(at-1000,at+4000,25),middle=await timedScan(at,at+3000,25);
  const winner=await timedScan(at+1000,at+2000,40),tie=await timedScan(at+1000,at+2000,35);
  for(const [current,other] of [[earliest,middle],[middle,earliest]]){
    for(const history of [[yesterday,winner,other],[other,winner,yesterday],[winner,yesterday,other]]){
      const a=attempt(current,...history),o=official(current,history);
      assert.deepEqual([a.counts.compressed,a.entries[0].unchangedDays,o.entries[0].offer.priceMinor],[0,0,4000]);
      for(const h of [[tie,...history],[...history,tie]]){
        assert.equal(official(current,h).selected,null);
        assert.equal(attempt(current,...h).mode,"ambiguous_day");
      }
    }
  }
});

test("a winning later sample cannot retroactively veto a partial deadline or a complete earlier price",async()=>{
  const yesterday=await timedScan(at-day,at-day+100,40);
  const winner=await timedScan(at+1000,at+2000,40,{terms:{license:"permanent"}});
  for(const partial of [true,false]){
    const current=await timedScan(at,at+3000,25,{partial,terms:{expiry:iso(reportAt+hour)}});
    const r=attempt(current,yesterday,winner),e=r.entries[0];
    assert.deepEqual([e.reminder,e.deltaMinor,e.purchaseBlocked,r.counts.compressed],["24h",partial?null:-1500,partial,0]);
  }
});

import {decodeSnapshot,encodeSnapshot,isOfficialCandidate} from "../src/snapshot-codec.mjs";

// Keep both slots occupied. Only release the sibling HTTP error once the
// collector has closed admission and started reading the partial body.
async function partialListRace(source,sibling,options,restartRequired,status){
  const sent=Promise.withResolvers(),reading=Promise.withResolvers();
  const {auth,events}=authorization();
  let pulls=0;
  const f=fixture({wishes:[1],auth,responses:{
    [source]:async()=>{
      await sent.promise;
      return new Response(new ReadableStream({async pull(controller){
        pulls++;
        reading.resolve();
        await tick();
        controller.enqueue(new TextEncoder().encode(JSON.stringify({restartRequired})));
        controller.close();
      }},{highWaterMark:0}),options);
    },
    [sibling]:async()=>{
      sent.resolve();
      await reading.promise;
      return status===401?unauthorized():limited("75");
    }
  }});
  const run=await f.collect(),d=run.diagnostics;
  const requests=[source,sibling].includes("copies")?5:4;
  assert.deepEqual(f.calls,["wishes","library","wait","collection","copies"].slice(0,requests));
  assert.deepEqual([f.peak,pulls,events,metrics(run)],[2,1,[],[requests,1,0]]);
  assert.deepEqual([run.status,run.restartRequired],["failed",restartRequired||undefined]);
  if(restartRequired)discardedRun(run);
  assert.deepEqual(d.error,{stage:"lists",code:"invalid_response",route:paths[source]});
  assert.equal(d.maxRetryAfterSeconds,status===429?75:undefined);
  assert.equal(d.failedSource,source==="wait"?"waitlist":source);
  const copy=decodeSnapshot(encodeSnapshot(run));
  assert.deepEqual(copy,run);
  const scope={account:revision,source:"itad",market:"CN",currency:"CNY",group:"paid",version:1};
  assert.equal(isOfficialCandidate(copy,{scope,date:"2036-03-01",reportAt}),false);
}

for(const restartRequired of [false,true]){
  const suffix=restartRequired?" with restart":" without restart";
  for(const [source,sibling] of [["wait","collection"],["collection","wait"],["collection","copies"],["copies","collection"]]){
    for(const options of [...fragments,{status:202}]){
      const signal=options.status??Object.keys(options.headers)[0];
      test("partial "+source+" "+signal+" keeps first error despite "+sibling+" 401"+suffix,
        ()=>partialListRace(source,sibling,options,restartRequired,401));
    }
  }
  test("partial waitlist keeps first error and late collection backoff"+suffix,
    ()=>partialListRace("wait","collection",{status:206},restartRequired,429));
}
