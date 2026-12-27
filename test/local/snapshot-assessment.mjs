// Synthetic Miniflare only. Use two bindings and keep the report side read-only.
import test from "node:test";
import assert from "node:assert/strict";
import {Miniflare} from "miniflare";
import {atDate,capture,day,hour,offer,series} from "../helpers/snapshot-series.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";
import {assessSnapshotHistory,compareSnapshotHistory} from "../../src/snapshot-history-compare.mjs";
import {prepareSnapshot,snapshotAttemptKey,stageSnapshot} from "../../src/snapshot-store.mjs";
import {sealLocator,snapshotIndexKeys,changeSnapshotRevision} from "../../src/snapshot-publication.mjs";

const date=atDate(Date.now()),at=Date.parse(date+"T08:45:00+08:00"),reportAt=at+900000;
const expiry=new Date(reportAt+hour).toISOString();
const terms={editionId:"regular",license:"permanent",renewal:null,drm:[{id:61}],platforms:[{id:2}],expiry};
const today=(t,amount)=>capture(t,[offer(amount,{expiry}),offer(amount,terms,2)]);
async function open(t){
  const mf=new Miniflare({cf:false,modules:true,script:"export default {}",d1Databases:{DB:"assessment"}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB"),reader=await mf.getD1Database("DB");
  await installSchema(db);
  const s=await series(db,reportAt);
  const {request,status}=await s.stage(await today(at-day,40));
  assert.equal(status,"ok");
  assert.equal((await s.history.publish(request)).status,"expired");
  // Only the disposable fixture may seed the prior publication. The D1
  // clock always enforces today's Beijing date on the real publisher.
  const ctx={...s.authority,...request,...await snapshotIndexKeys(s.authority)};
  const attempt=await snapshotAttemptKey(ctx),sealed=await sealLocator(ctx,attempt);
  const write=await db.prepare(`INSERT INTO snapshot_official
    (scope,archive_day,revision,version,attempt,envelope,reference) VALUES(?,?,?,1,?,?,?)`)
    .bind(ctx.scopeId,ctx.date,ctx.revision,attempt,ctx.envelopeId,sealed).run();
  assert.equal(write.meta.changes,1);
  const first=await s.add(await today(at-2*hour,40),true),last=await s.add(await today(at,25));
  let reads=0;
  const onlyRead={prepare(sql){
    assert.match(sql,/^SELECT\s/i);
    return {bind(...args){return {all(){reads++;return reader.prepare(sql).bind(...args).all();}};}};
  }};
  t.after(()=>t.diagnostic(JSON.stringify({reads,writes:0})));
  const assess=(options={})=>assessSnapshotHistory(onlyRead,s.authority,{date,limit:1,view:"latest",...options});
  return {...s,db,onlyRead,assess,first,last};
}

test("local D1 separates the two pinned prices from coverage and eligibility",async t=>{
  const s=await open(t);
  const before=await compareSnapshotHistory(s.onlyRead,s.authority,{date,view:"latest"});
  assert.equal(before.report.entries[0].deltaMinor,-1500);
  for(const [view,listed] of [["latest",2500],["official",4000]]){
    const r=await s.assess({view,historyCoverage:"confirmed"});
    assert.deepEqual([r.status,r.coverage,r.verifiedRounds],["ok","unknown",2]);
    const {entries,counts}=r.report;
    assert.deepEqual([counts.eligible,counts.priceDrops,counts.expiring24],[0,0,1]);
    assert(entries.every(e=>e.price.listedMinor===listed&&e.price.deltaMinor===null&&e.purchaseBlocked));
    assert.equal(entries.find(e=>e.offer.shopId===2).reminder,"24h");
  }
});

test("a legacy unregistered package cannot turn a partial renewal into a purchase or alert",async t=>{
  const s=await open(t);
  const c={...s.authority,attemptId:crypto.randomUUID(),date,reportAt};
  const pack=await prepareSnapshot(await capture(at-hour,[30,35,38].map((amount,i)=>
    offer(40+i,{renewal:{period:"month",price:{currency:"CNY",amount}}}))),c);
  assert.equal((await stageSnapshot(s.db,pack,{...c,envelopeId:pack.envelopeId})).status,"ok");
  const latest=await s.assess({reference:s.last});
  const row=latest.report.entries.find(e=>e.offer.shopId===1);
  assert.deepEqual([latest.verifiedRounds,row.price.deltaMinor,row.reminder,row.eligibility.status],
    [2,null,null,"unknown"]);
  assert.equal(latest.report.counts.expiring24,1);
});

test("cold assessments cannot accept stale references, skipped pages or a retired revision",async t=>{
  const s=await open(t);
  assert.deepEqual(await s.assess({reference:s.first}),{status:"stale"});
  assert.deepEqual(await s.assess({cursor:"skip"}),{status:"invalid"});
  assert.deepEqual(await s.assess({baselineDate:atDate(at-30*day)}),{status:"expired"});
  assert.equal((await changeSnapshotRevision(s.db,{key:s.authority.key,previous:s.state.active,next:"next"})).status,"ok");
  assert.deepEqual(await s.assess(),{status:"account_changed"});
});

test("a same-day incomplete registration stops the read with no assessment",async t=>{
  const s=await open(t);
  await s.add(await capture(at-hour,[],at-hour,{wishes:[1,2]}));
  assert.deepEqual(await s.assess(),{status:"partial"});
  assert.deepEqual(await s.assess({view:"official"}),{status:"partial"});
});
