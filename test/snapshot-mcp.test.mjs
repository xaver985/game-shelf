import test from "node:test";
import assert from "node:assert/strict";
import {rpc,tools} from "../src/core.mjs";
import {managedMcp} from "../src/worker.mjs";
import {fixture,T,D,H,R,label,listing,detailed} from "./helpers/snapshot-application.mjs";

const date=label(T),before=label(T-D),status="snapshot_status",snapshot="daily_snapshot",changes="daily_changes";
const message=(method,params)=>({jsonrpc:"2.0",id:7,method,params});
async function send(reader,method,params){
  const req=new Request("https://local.invalid/mcp",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(message(method,params))});
  const r=await managedMcp(req,{},reader);
  assert.equal(r.status,200);
  const body=await r.text();
  assert(Buffer.byteLength(body)<128*1024);
  return JSON.parse(body);
}
const list=async reader=>(await send(reader,"tools/list")).result.tools;
// Exercise the JSON Schema vocabulary used by these outputs on the actual
// wire value, including nullable fields, required keys and page bounds.
function matches(schema,value){
  if(schema.anyOf)return schema.anyOf.some(branch=>matches(branch,value));
  if(schema.enum&&!schema.enum.includes(value))return false;
  if("const" in schema&&value!==schema.const)return false;
  const type=value===null?"null":Array.isArray(value)?"array":Number.isInteger(value)?"integer":typeof value;
  if(schema.type&&![schema.type].flat().includes(type))return false;
  if(schema.pattern&&!new RegExp(schema.pattern).test(value))return false;
  if(type==="integer"&&(value<schema.minimum||value>schema.maximum))return false;
  if(type==="array")return !(value.length>schema.maxItems)&&(!schema.items||value.every(v=>matches(schema.items,v)));
  if(type!=="object")return true;
  if(schema.required?.some(key=>!Object.hasOwn(value,key)))return false;
  return Object.entries(value).every(([key,v])=>{
    const child=schema.properties?.[key]??schema.additionalProperties;
    return child===undefined||child!==false&&matches(child,v);
  });
}
async function create(t,scheduleEnabled=false){
  const s=fixture(t),session=await s.start();
  const reader=session.historyTools({scheduleEnabled});
  const schema=new Map((await list(reader)).slice(15).map(d=>[d.name,d.outputSchema]));
  const sql=s.db.sql;
  const changes=()=>sql.prepare("SELECT total_changes() n").get().n;
  async function invoke(name,args={},via=reader){
    const calls=s.state.calls.length,writes=changes();
    const reply=await send(via,"tools/call",{name,arguments:args});
    assert.equal(changes(),writes);
    assert.equal(s.state.calls.length,calls);
    if(reply.result)assert.equal(reply.result._meta["gameshelf/performance"].requests,0);
    return reply;
  }
  async function get(name,args,via){
    const {result}=await invoke(name,args,via);
    assert.equal(result.isError,undefined,result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
    const data=result.structuredContent;
    assert(matches(schema.get(name),data),name+" output failed schema for "+data.status);
    assert.equal(data.date,args?.date??label(s.state.now));
    assert.equal(data.currency,"CNY");
    assert.equal(data.market,"CN");
    assert(!result.content[0].text.includes(s.profile.revision));
    return data;
  }
  async function reopen(){
    const opened=await s.app(s.db.second()).open(s.profile);
    assert.equal(opened.status,"ok");
    return opened.session.historyTools({scheduleEnabled});
  }
  return {...s,session,reader,get,invoke,reopen};
}

test("MCP history: opt-in discovery adds three read-only schemas, preserving all 15 original tools",async t=>{
  const s=await create(t);
  const standard=await list(),extended=await list(s.reader);
  assert.deepEqual(standard,tools);
  assert.equal(standard.length,15);
  assert.deepEqual(extended.slice(0,15),standard);
  assert.equal(extended.length,18);
  assert.deepEqual(extended.slice(15).map(d=>d.name),[status,snapshot,changes]);
  for(const def of extended.slice(15)){
    assert.equal(def.annotations.readOnlyHint,true);
    assert.equal(def.annotations.destructiveHint,false);
    assert.equal(def.inputSchema.additionalProperties,false);
    assert.equal(def.outputSchema.type,"object");
    assert.equal(def.outputSchema.additionalProperties,false);
    assert.equal((await send(undefined,"tools/call",{name:def.name})).error.code,-32602);
  }
  const standardRpc=await rpc(message("tools/list"),{});
  assert.deepEqual(standardRpc.result.tools,tools);
  assert.equal((await send(s.reader,"initialize")).result.serverInfo.name,"gameshelf-mcp");
});

test("MCP history: empty archive, missing publication and disabled group are distinct",async t=>{
  const s=await create(t,true);
  s.set(T);
  const initial=await s.get(status);
  assert.equal(initial.status,"missing");
  assert.equal(initial.schedule.status,"due");
  assert.equal(initial.attempts,0);
  assert.equal(initial.official,null);
  for(const name of [status,snapshot,changes]){
    const off=await s.get(name,{scope:"giveaway"});
    assert.equal(off.enabled,false);
    assert.equal(off.status,"disabled");
  }
  assert.equal((await s.get(changes)).counts,null);
  s.state.wishes=[];
  assert.equal((await s.session.collect()).status,"published");
  const empty=await s.get(snapshot,{date,scope:"paid"});
  assert.equal(empty.status,"empty");
  assert.equal(empty.counts.games,0);
  assert.deepEqual(empty.items,[]);
  assert.equal(empty.nextCursor,null);
});

test("MCP history: first day retains every shop without inventing promotions",async t=>{
  const s=await create(t);
  await s.latest(s.session);
  const a=await s.get(status,{date});
  assert.equal(a.status,"complete");
  assert.equal(a.official.startedAt,new Date(T).toISOString());
  assert.equal(a.official.sources.wishlist.records,2);
  assert.equal(a.official.prices.receivedGames,2);
  assert.equal(a.sourceCoverage,"confirmed");
  assert.equal(a.schedule.status,"disabled");
  const b=await s.get(snapshot,{date});
  assert.equal(b.snapshotId,a.official.snapshotId);
  assert.equal(b.items.length,3);
  const first=await s.get(changes,{date});
  assert.equal(first.mode,"no_baseline");
  assert.equal(first.baselineDate,null);
  assert.equal(first.counts.priceDrops,0);
  assert.equal(first.counts.changed,0);
  assert(first.items.every(i=>!i.labels.length&&i.price.deltaMinor===null));
  assert.deepEqual(first.notCovered,["steam_store_direct","gog_direct","epic"]);
  t.diagnostic(JSON.stringify({first:first.counts,source:a.official.prices}));
});

test("MCP history: reported drops, valid reminders and checkout evidence match the application",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  await s.latest(s.session);
  const a=await s.get(changes,{date});
  const expected=await s.session.report();
  assert.equal(a.status,"complete");
  assert.equal(a.mode,"adjacent");
  assert.equal(a.baselineDate,before);
  assert.equal(a.daysApart,1);
  assert.equal(a.counts.priceDrops,2);
  assert.equal(a.counts.samePrice,1);
  for(const item of a.items){
    const e=expected.report.entries.find(e=>e.offer.shopId===item.offer.shopId&&e.gameId===item.gameId);
    for(const k of ["offer","price","ownership","eligibility","purchaseBlocked","reminder"])assert.deepEqual(item[k],e[k]);
  }
  const dropped=a.items.find(i=>i.price.deltaMinor===-2000);
  assert(dropped.labels.includes("price_drop"));
  assert.equal(dropped.reminder,"24h");
  assert.equal(dropped.eligibility.status,"eligible");
  assert.equal(dropped.purchaseBlocked,false);
  t.diagnostic(JSON.stringify({adjacent:a.counts,baseline:a.baselineDate,delta:dropped.price.deltaMinor}));
});

test("MCP history: three consecutive Beijing dates remain separately queryable after midnight",async t=>{
  const s=await create(t);
  for(const [i,p] of [[2,35],[1,30],[0,20]]){
    s.set(T-i*D,[listing(p)]);
    assert.equal((await s.session.collect()).status,"published");
  }
  s.state.now=R;
  for(const [d,delta] of [[T-D,-500],[T,-1000]]){
    const result=await s.get(changes,{date:label(d)});
    assert.equal(result.status,"complete");
    assert.equal(result.baselineDate,label(d-D));
    assert.equal(result.counts.priceDrops,1);
    assert.equal(result.items.find(i=>i.price.deltaMinor===delta).offer.priceMinor,d===T?2000:3000);
    if(d<T){
      assert.equal(result.counts.expiring24+result.counts.expiring48,0);
      assert(result.items.every(x=>x.reminder===null&&x.purchaseBlocked));
    }
    t.diagnostic(JSON.stringify({day:label(d),baseline:result.baselineDate,delta,mode:result.mode}));
  }
});

test("MCP history: gap uses the nearest retained official date, never a partial intervening attempt",async t=>{
  const s=await create(t);
  s.set(T-2*D,[listing(50)]);
  assert.equal((await s.session.collect()).status,"published");
  s.set(T-D,[listing(45)],true);
  assert.equal((await s.session.collect()).status,"partial");
  s.set(T,[listing(22)]);
  await s.session.collect();
  const prior=await s.get(status,{date:before});
  assert.equal(prior.status,"partial");
  assert.equal(prior.sourceCoverage,"partial");
  assert.equal(prior.official,null);
  assert.equal(prior.latestAttempt.prices.missingGames,1);
  const gap=await s.get(changes);
  assert.equal(gap.mode,"gap");
  assert.equal(gap.daysApart,2);
  assert.equal(gap.baselineDate,label(T-2*D));
  assert.equal(gap.counts.priceDrops,0);
  assert.equal(gap.counts.newPromotions,0);
  assert.equal(gap.counts.samePrice,1);
  assert.equal(gap.counts.unchanged,0);
  assert(gap.items.some(i=>i.price.change==="observed_lower"&&i.labels.includes("observed_lower")));
  t.diagnostic(JSON.stringify({gap:gap.mode,days:gap.daysApart,labels:gap.items.map(i=>i.labels)}));
});

test("MCP history: later partial and failed attempts never overwrite or masquerade as the official winner",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T);
  await s.session.collect();
  const a=await s.get(snapshot);
  s.set(T+H,[listing(11)],true);
  assert.equal((await s.session.collect()).status,"partial");
  const partial=await s.get(status);
  assert.equal(partial.official.snapshotId,a.snapshotId);
  assert.equal(partial.latestAttempt.status,"partial");
  assert.equal(partial.latestAttempt.complete,false);
  assert.equal(partial.latestAttempt.prices.missingGames,1);
  const page=await s.get(snapshot,{view:"latest"});
  assert.equal(page.status,"partial");
  assert(page.items.some(i=>i.offer===null&&i.price===null&&i.coverage==="missing"));
  assert(page.items.every(i=>i.purchaseBlocked&&i.reminder===null));
  assert.equal((await s.get(changes,{view:"latest"})).counts,null);
  s.set(T+2*H);
  s.state.error=503;
  assert.equal((await s.session.collect()).status,"failed");
  const last=await s.get(status);
  assert.equal(last.latestAttempt.status,"failed");
  assert.equal(last.latestAttempt.failedSource,"prices");
  assert.equal((await s.get(snapshot,{view:"latest"})).sourceCoverage,"failed");
  assert.equal((await s.get(snapshot)).snapshotId,a.snapshotId);
  assert.equal((await s.get(changes,{view:"latest"})).status,"failed");
  t.diagnostic(JSON.stringify({winner:a.official.startedAt,partial:partial.latestAttempt.status,
    failed:last.latestAttempt.status,attempts:last.attempts}));
});

test("MCP history: no offers, a real zero listing and unknown ownership evidence are distinct",async t=>{
  const s=await create(t);
  s.set(T,[]);
  s.state.rows[1].deals=[listing(0)];
  await s.session.collect();
  const page=await s.get(snapshot);
  assert.equal(page.counts.noOffers,1);
  const absent=page.items.find(i=>i.offer===null),zero=page.items.find(i=>i.offer);
  assert.equal(absent.coverage,"no_offers");
  assert.equal(absent.price,null);
  assert.equal(zero.price.listedMinor,0);
  assert.equal(zero.ownership.game,"not_found");
  assert.equal(zero.ownership.relation,"unknown");
  assert.equal(zero.eligibility.status,"blocked");
  assert(zero.purchaseBlocked);
});

test("MCP history: direct holding and unknown checkout prevent implicit eligibility",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T);
  s.state.library=[1];
  await s.session.collect();
  const data=await s.get(snapshot);
  const held=data.items.find(i=>i.steamAppIds.includes(1));
  assert.equal(held.ownership.game,"in_library");
  assert.equal(held.ownership.relation,"unknown");
  assert.equal(held.eligibility.status,"unknown");
  assert.equal(held.price.checkout.totalMinor,null);
  assert.equal(held.reminder,null);
  assert(data.items.every(i=>i.purchaseBlocked));
});

test("MCP history: old unregistered round cannot restore a misleading change or purchase permission",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T-2*H,[listing(38),listing(39,2)]);
  await s.session.collect();
  s.set(T-H,detailed);
  const old=await s.legacy();
  await s.latest(s.session);
  const unresolved=await s.get(changes,{view:"latest"});
  assert.equal(unresolved.historyCoverage,"unknown");
  assert.equal(unresolved.counts.changed,0);
  assert.equal(unresolved.counts.eligible,0);
  assert.equal(unresolved.counts.expiring24,0);
  const reference=unresolved.official.snapshotId;
  assert.equal((await s.session.register(old)).status,"ok");
  const known=await s.get(changes,{view:"latest"});
  assert.equal(known.official.snapshotId,reference);
  assert.equal(known.historyCoverage,"confirmed");
  assert.equal(known.counts.priceDrops,1);
  const good=known.items.find(i=>i.offer.shopId===2);
  assert.equal(good.price.deltaMinor,-300);
  assert.equal(good.reminder,"24h");
  assert.equal(good.eligibility.status,"eligible");
  assert(!known.items.some(i=>i.steamAppIds.includes(1)&&i.offer.shopId===1));
});

test("MCP history: fixed comparison clock and both day references survive reopening between pages",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  await s.latest(s.session);
  for(const name of [snapshot,changes]){
    const options={date,scope:"paid",view:"official"};
    const full=await s.get(name,options);
    let page=await s.get(name,{...options,limit:1});
    const all=page.items.slice();
    assert(page.nextCursor);
    while(page.nextCursor){
      s.state.now+=1999;
      page=await s.get(name,{...options,limit:1,cursor:page.nextCursor},await s.reopen());
      assert.equal(page.comparisonAt,full.comparisonAt);
      assert.equal(page.snapshotId,full.snapshotId);
      assert.equal(page.baselineSnapshotId,full.baselineSnapshotId);
      assert.deepEqual(page.counts,full.counts);
      all.push(...page.items);
      assert(all.length<=full.items.length);
    }
    assert.deepEqual(all,full.items);
    assert.equal(page.nextCursor,null);
    t.diagnostic(JSON.stringify({tool:name,pages:all.length,total:page.counts.items,last:page.nextCursor}));
  }
});

test("MCP history: an old cursor cannot continue a new selection, date, page size, tool or view",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  await s.latest(s.session);
  const first=await s.get(snapshot,{limit:1});
  const args={limit:1,cursor:first.nextCursor};
  assert(args.cursor);
  for(const [name,change] of [[snapshot,{date:before}],[snapshot,{limit:2}],
    [snapshot,{view:"latest"}],[changes,{}],[snapshot,{scope:"giveaway"}]]){
    const r=await s.invoke(name,{...args,...change});
    assert(r.result.isError);
    assert.match(r.result.content[0].text,/restart/i);
  }
  s.set(R+1);
  assert.equal((await s.session.collect()).status,"additional");
  assert((await s.invoke(snapshot,args)).result.isError);
  const fresh=await s.get(snapshot,{limit:1});
  s.state.now+=15*60000;
  assert((await s.invoke(snapshot,{limit:1,cursor:fresh.nextCursor})).result.isError);
});

test("MCP history: an ordinary account switch invalidates the old reader and its outstanding page",async t=>{
  const s=await create(t);
  await s.latest(s.session);
  const page=await s.get(snapshot,{limit:1});
  const replacement=await s.session.switchAccount(s.createProfile());
  assert.equal(replacement.status,"ok");
  assert((await s.invoke(snapshot)).result.isError);
  const other=replacement.session.historyTools();
  assert.equal((await s.get(status,{},other)).status,"missing");
  await replacement.session.collect();
  assert((await s.invoke(snapshot,{limit:1,cursor:page.nextCursor},other)).result.isError);
});

test("MCP history: 30 Beijing dates include today and the oldest retained snapshot",async t=>{
  const s=await create(t);
  s.set(T-29*D);
  await s.session.collect();
  s.state.now=T;
  const oldest=label(T-29*D);
  assert.equal((await s.get(snapshot,{date:oldest})).status,"complete");
  s.state.now=T+D;
  for(const name of [status,snapshot,changes]){
    const expired=await s.get(name,{date:oldest});
    assert.equal(expired.status,"expired");
    assert.equal(expired.official,null);
  }
});

test("MCP history: invalid dates and pagination options have explicit local errors",async t=>{
  const s=await create(t);
  s.set(T);
  for(const [name,args] of [[changes,{date:"2036-02-30"}],[snapshot,{date:label(T+D)}],[changes,{limit:0}],
    [status,{limit:1}],[status,{scope:"other"}],[snapshot,{view:"earliest"}],[snapshot,{limit:21}]]){
    const r=await s.invoke(name,args);
    assert.equal(r.result.isError,true);
    assert.match(r.result.content[0].text,/Beijing/);
  }
});

test("MCP history: running collection is visible, status never starts another run",async t=>{
  const s=await create(t,true);
  const scheduledTime=T-75*60000;
  s.set(scheduledTime);
  const pending=Promise.withResolvers(),resume=Promise.withResolvers();
  s.state.onPrices=async()=>{pending.resolve();await resume.promise;};
  const job=s.session.scheduler({enabled:true}).scheduled({cron:"45 0 * * *",scheduledTime});
  try{
    await pending.promise;
    const current=await s.get(status);
    assert.equal(current.status,"running");
    assert.equal(current.schedule.status,"running");
    assert.equal(current.official,null);
    assert.equal(current.latestAttempt,null);
    assert.equal((await s.get(snapshot)).counts,null);
  }finally{resume.resolve();}
  assert.equal((await job).outcome,"published");
  assert.equal((await s.get(status)).status,"complete");
  assert.equal(s.state.calls.filter(path=>path==="/games/prices/v3").length,1);
});

test("MCP history: simultaneous incompatible winners do not yield changes or checkout",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T,[listing(30)]);
  assert.equal((await s.session.collect()).status,"published");
  s.set(T,[listing(20)]);
  assert.equal((await s.session.collect()).status,"additional");
  for(const name of [status,snapshot,changes]){
    const result=await s.get(name);
    assert.equal(result.status,"conflict");
    assert.equal(result.historyCoverage,"conflict");
    if(name!==status){
      assert.deepEqual(result.items,[]);
      assert.equal(result.counts,null);
    }
  }
});

test("MCP history: a new promotion and a new lowest shop never label an unrelated seller",async t=>{
  const s=await create(t);
  s.set(T-D,[listing(50),listing(30,2),listing(39,3)]);
  await s.session.collect();
  s.set(T,[listing(20),listing(30,2),listing(39,3)]);
  await s.session.collect();
  const a=await s.get(changes),b=await s.get(snapshot);
  assert.equal(a.counts.newPromotions,1);
  assert.equal(a.counts.changed,1);
  const winner=a.items.find(i=>i.price.deltaMinor===-3000);
  assert(winner.labels.includes("new_promotion"));
  assert(winner.labels.includes("lowest_shop_changed"));
  assert.deepEqual(b.items.find(i=>i.offer.shopId===3).labels,[]);
  assert.equal(b.baselineSnapshotId,a.baselineSnapshotId);
  assert.deepEqual(b.items.find(i=>i.offer.shopId===3).price.change,"same");
});

test("MCP history: an unresolved prior day lowers confidence in both views of today's snapshot",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T-D+H,[listing(35)]);
  const old=await s.legacy();
  await s.latest(s.session);
  const a=await s.get(snapshot),b=await s.get(changes);
  for(const data of [a,b]){
    assert.equal(data.historyCoverage,"unknown");
    assert.equal(data.counts.comparable,0);
    assert.equal(data.counts.eligible,0);
    assert.equal(data.counts.expiring24,0);
  }
  assert.equal(a.snapshotId,b.snapshotId);
  assert.equal((await s.session.register(old)).status,"ok");
  const next=await s.get(snapshot);
  assert.equal(next.historyCoverage,"confirmed");
  assert.equal(next.snapshotId,a.snapshotId);
  assert.equal(next.counts.priceDrops,2);
});

test("MCP history: long links reduce page size without losing offers or repeating identical deals",async t=>{
  const s=await create(t);
  const offers=Array.from({length:24},(_,i)=>listing(20,i+1,{url:"https://shop.invalid/"+String(i)+"/"+"x".repeat(3500)}));
  s.set(T,[...offers,offers[0]]);
  await s.session.collect();
  const rows=[],sizes=[];
  let cursor;
  do{
    const page=await s.get(snapshot,{limit:20,...(cursor?{cursor}:{})});
    assert.equal(page.status,"complete");
    assert.equal(page.counts.items,25);
    assert(page.items.length>0);
    rows.push(...page.items);
    sizes.push(page.items.length);
    cursor=page.nextCursor;
    assert(rows.length<=25);
  }while(cursor);
  assert.equal(cursor,null);
  assert(sizes[0]<20);
  assert.equal(new Set(rows.map(i=>i.gameId+"/"+i.offer.shopId)).size,25);
  assert.deepEqual(rows.filter(i=>i.steamAppIds.includes(1)).map(i=>i.offer.url).sort(),offers.map(o=>o.url).sort());
  t.diagnostic(JSON.stringify({pages:sizes,unique:rows.length}));
});

test("MCP history: latest and official snapshots remain distinct, previous-day cursors expire at midnight",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  await s.latest(s.session);
  const first=await s.get(snapshot);
  s.set(T+2*H,[listing(10),listing(36,2)]);
  assert.equal((await s.session.collect()).status,"additional");
  s.state.now=T+14*H-1;
  const last=await s.get(snapshot,{view:"latest",limit:1});
  assert.notEqual(last.snapshotId,first.snapshotId);
  assert.equal(last.snapshotId,last.latestAttempt.snapshotId);
  assert.equal(last.official.snapshotId,first.snapshotId);
  assert(last.nextCursor);
  const page=await s.get(snapshot,{view:"latest",limit:1,cursor:last.nextCursor},await s.reopen());
  assert.equal(page.snapshotId,last.snapshotId);
  s.state.now++;
  assert((await s.invoke(snapshot,{date,view:"latest",limit:1,cursor:last.nextCursor})).result.isError);
  const prior=await s.get(snapshot,{date});
  assert.equal(prior.snapshotId,first.snapshotId);
  assert(prior.items.every(i=>i.reminder===null&&i.purchaseBlocked));
});

test("MCP history: expiry is computed at the read time and an expired listing is not a change",async t=>{
  const s=await create(t);
  await s.prior(s.session);
  s.set(T,[listing(25,1,{expiry:new Date(R).toISOString()}),listing(25,2)]);
  await s.session.collect();
  s.state.now=R-1;
  const find=page=>page.items.find(i=>i.steamAppIds.includes(1)&&i.offer.shopId===1);
  assert.equal(find(await s.get(changes)).reminder,"24h");
  s.state.now=R;
  const expired=find(await s.get(snapshot));
  assert.equal(expired.price.status,"expired_since_sample");
  assert.equal(expired.price.deltaMinor,null);
  assert.equal(expired.reminder,null);
  assert(expired.purchaseBlocked);
  const live=await s.get(changes);
  assert.equal(find(live),undefined);
  assert.equal(live.counts.priceDrops,1);
  assert(live.items.some(i=>i.offer.shopId===2&&i.reminder==="24h"));
});

test("MCP history: paid membership, exact product and new shop have separate change labels",async t=>{
  const s=await create(t);
  s.set(T-D,[listing(30)]);
  await s.session.collect();
  s.set(T,[listing(20,1,{editionId:13}),listing(19,2)]);
  await s.session.collect();
  const report=await s.get(changes);
  const first=report.items.find(i=>i.steamAppIds.includes(1)&&i.offer.shopId===1);
  assert(first.labels.includes("new_edition"));
  assert.equal(first.price.deltaMinor,null);
  assert(report.items.some(i=>i.offer.shopId===2&&i.labels.includes("new_shop")));
  assert.equal(report.counts.priceDrops,0);
  assert.equal(report.counts.newPromotions,0);
});
