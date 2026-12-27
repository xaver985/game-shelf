// Local Miniflare only. D1 evaluates its own Beijing day for publication.
import test from "node:test";
import assert from "node:assert/strict";
import {Miniflare} from "miniflare";
import {hour,day,atDate,offer,plans,capture,series} from "../helpers/snapshot-series.mjs";
import {monitor} from "../helpers/snapshot-monitor.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";
import {compareSnapshotHistory} from "../../src/snapshot-history-compare.mjs";
import {changeSnapshotRevision,sealLocator,snapshotIndexKeys} from "../../src/snapshot-publication.mjs";
import {snapshotAttemptKey} from "../../src/snapshot-store.mjs";

const date=atDate(Date.now()),at=Date.parse(date+"T08:45:00+08:00"),reportAt=at+900000;
const expiry=new Date(reportAt+hour).toISOString();
async function setup(t){
  const mf=new Miniflare({cf:false,modules:true,script:"export default {}",d1Databases:{DB:"history-compare"}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB"),peer=await mf.getD1Database("DB");
  await installSchema(db);
  const s=await series(db,reportAt);
  // Seed yesterday's sealed pointer on the disposable DB only. The normal
  // publication interface must refuse any attempt to publish it today.
  const {request,status}=await s.stage(await capture(at-day,[offer(40)]));
  assert.equal(status,"ok");
  assert.equal((await s.history.publish(request)).status,"expired");
  const ctx={...s.authority,...request,...await snapshotIndexKeys(s.authority)};
  const attempt=await snapshotAttemptKey(ctx),ref=await sealLocator(ctx,attempt);
  const saved=await db.prepare(`INSERT INTO snapshot_official
    (scope,archive_day,revision,version,attempt,envelope,reference) VALUES(?,?,?,1,?,?,?)`)
    .bind(ctx.scopeId,ctx.date,ctx.revision,attempt,ctx.envelopeId,ref).run();
  assert.equal(saved.meta.changes,1);
  assert.equal((await s.history.official({date:request.date})).status,"ok");
  const first=await s.add(await capture(at-2*hour,[offer(40)]),true);
  const last=await s.add(await capture(at,[offer(25,{expiry})]));
  const compare=(options={},client=peer)=>compareSnapshotHistory(client,s.authority,{date,view:"latest",limit:1,...options});
  return {...s,first,last,compare,db,peer};
}

test("local D1 authenticates the middle renewal plans on a second binding without a write",async t=>{
  const s=await setup(t);
  const clean=await s.compare({reference:s.last});
  assert.equal(clean.report.entries[0].deltaMinor,-1500);
  await s.add(await capture(at-hour,plans));
  const reader=monitor(s.peer);
  const result=await s.compare({},reader);
  const e=result.report.entries[0];
  assert.deepEqual([result.verifiedRounds,e.reason,e.deltaMinor,e.reminder,e.purchaseBlocked,reader.stats.writes],
    [3,"terms_unknown",null,null,true,0]);
  assert.equal((await s.compare({view:"official"})).report.entries[0].deltaMinor,0);
  assert.deepEqual(await s.compare({reference:s.first}),{status:"stale"});
  assert.deepEqual(await s.compare({baselineDate:atDate(at-30*day)}),{status:"expired"});
});

test("local D1 disallows partially consumed pages and concurrent appends",async t=>{
  const s=await setup(t);
  const page=await s.history.list({date,limit:1});
  assert(page.nextCursor);
  assert.deepEqual(await s.compare({cursor:page.nextCursor}),{status:"invalid"});
  let hit=false;
  const reader=monitor(s.peer,async(sql,send)=>{
    const result=await send();
    if(!hit&&sql.includes("ORDER BY seq DESC LIMIT ?")){
      hit=true;
      await s.add(await capture(at-hour,plans));
    }
    return result;
  });
  assert.deepEqual(await s.compare({},reader),{status:"unconfirmed"});
  assert(hit);
  assert.equal((await s.compare()).report.entries[0].reason,"terms_unknown");
});

test("local D1 rejects an unacknowledged package and a retired reader",async t=>{
  const s=await setup(t);
  const stop=monitor(s.db,(sql,send)=>{if(sql.includes("SET ready=1"))throw Error("paused");return send();});
  const pending=await s.stage(await capture(at-hour,plans),stop);
  assert.equal(pending.ready,false);
  assert.deepEqual(await s.compare(),{status:"unconfirmed"});
  assert.equal((await s.history.stage(pending.pack,pending.request)).status,"ok");
  assert.equal((await s.compare()).report.entries[0].purchaseBlocked,true);
  assert.equal((await changeSnapshotRevision(s.db,{key:s.authority.key,previous:s.state.active,next:"other"})).status,"ok");
  assert.deepEqual(await s.compare(),{status:"account_changed"});
});
