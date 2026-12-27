import test from "node:test";
import assert from "node:assert/strict";
import {compareSnapshots} from "../src/snapshot-compare.mjs";
import {compareSnapshotHistory} from "../src/snapshot-history-compare.mjs";
import {sealLocator,snapshotIndexKeys} from "../src/snapshot-publication.mjs";
import {snapshotAttemptKey} from "../src/snapshot-store.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";
import {monitor} from "./helpers/snapshot-monitor.mjs";
import {at,expected,id} from "./helpers/snapshot-fixture.mjs";
import {atDate,capture,day,hour,offer,plan,series} from "./helpers/snapshot-series.mjs";

const {date,reportAt}=expected,prior=atDate(at-day);
const ending=hours=>({expiry:new Date(reportAt+hours*hour).toISOString()});
const retry=(deals,missing="price")=>capture(at,deals,at+100,{wishes:[1,2],
  ...(missing==="mapping"?{mapping:{"app/1":id(1)}}:{})});
const previous=await capture(at-day,[offer(40)]),first=await capture(at-2*hour,[offer(40)]);
const middle=amount=>capture(at-hour,[30,35,38].map((p,i)=>offer(40+i,{renewal:plan(p+amount)})));
const b=await middle(0),c=await middle(1);
const attempt=(last,...evidence)=>compareSnapshots(last,[previous,first,...evidence],{reportAt});
const shop=(r,n)=>r.entries.find(row=>row.offer.shopId===n);
function unknown(r,urgency){
  const e=shop(r,1);
  assert.deepEqual([r.mode,r.baseline,r.counts.priceDrops,r.counts.changedGames],["incomplete",null,0,0]);
  assert.deepEqual([e.urgency,e.reason,e.ineligibleReason,e.reminder,e.display,e.purchaseBlocked],
    [urgency,"terms_unknown","terms_unknown",null,"standard",true]);
  assert.deepEqual([e.deltaMinor,e.labels,e.alternative,r.games[0].lowest.deltaMinor,
    r.games[0].applicableLowest.currentMinor],[null,[],null,null,null]);
}

for(const missing of ["mapping","price"])test("same-time renewal disagreement cannot authorize a partial "+missing+" retry",async()=>{
  for(const [hours,urgency] of [[1,"24h"],[36,"48h"]]){
    const last=await retry([offer(25,ending(hours))],missing);
    assert.equal(shop(attempt(last),1).reminder,urgency);
    for(const rounds of [[b],[c],[b,c],[c,b],[b,structuredClone(b),c],[c,b,structuredClone(c)]]){
      const r=attempt(last,...rounds);
      unknown(r,urgency);
      assert.deepEqual([r.counts.expiring24,r.counts.expiring48],[0,0]);
      const published=compareSnapshots(last,[previous,first,...rounds],{reportAt,view:"official"});
      const e=shop(published,1);
      assert.deepEqual([published.selected.observedAt,e.offer.priceMinor,e.deltaMinor,e.unchangedDays],
        [first.prices.observedAt,4000,0,2]);
    }
  }
});

test("one veto among conflicting peers survives all positions without silencing another store",async()=>{
  const exact=await capture(at-hour,[offer(33)]);
  const unrelated=await capture(at-hour,[offer(30,{renewal:plan(39),productId:"different"})]);
  const last=await retry([offer(25,ending(1)),offer(28,ending(37),2)]);
  assert.equal(shop(attempt(last,exact,unrelated),1).reminder,"24h");
  for(const history of [[b,exact,unrelated],[exact,b,unrelated],[unrelated,exact,b]]){
    const r=attempt(last,...history);
    unknown(r,"24h");
    const other=shop(r,2);
    assert.deepEqual([other.reminder,other.purchaseBlocked,other.alternative,r.counts.expiring24,r.counts.expiring48],
      ["48h",true,null,0,1]);
  }
});

test("a conflicting earlier plan cannot revive an expired replacement or a foreign veto",async()=>{
  const last=await retry([offer(25,ending(-0.1)),offer(20,ending(36),2)]);
  const r=attempt(last,b,c);
  const expired=shop(r,1);
  assert.deepEqual([expired.state,expired.ineligibleReason,expired.alternative,expired.purchaseBlocked],
    ["expired_since_sample","terms_unknown",null,true]);
  const foreign=structuredClone(b);
  foreign.scope.account="other";
  const concurrent=await capture(at-hour,[offer(38,{renewal:plan(30)})],at+100);
  const active=await retry([offer(25,ending(1))]);
  assert.equal(shop(attempt(active,concurrent,foreign),1).reminder,"24h");
});

async function history(t){
  let today=prior;
  const db=snapshotDb(t,()=>today),peer=db.second(),s=await series(db,reportAt-day);
  await s.add(previous,true);
  const yesterday=await s.stage(await capture(at-day-hour,[offer(28)]));
  today=date;s.state.time=reportAt;
  await s.add(first,true);
  const current=await s.stage(await capture(at,[offer(25,ending(1))]));
  for(const item of [yesterday,current])assert.equal(item.status,"ok");
  const read=async(target=db)=>compareSnapshotHistory(target,s.authority,{date,view:"latest",limit:1});
  const control=await read();
  assert.deepEqual([control.status,control.report.entries[0].deltaMinor,control.report.entries[0].reminder],["ok",-1500,"24h"]);
  return {...s,db,peer,read,yesterday,current};
}

for(const target of [prior,date])test("a changed "+target+" package with intact locator bytes stops delivery",async t=>{
  for(const dest of [date,prior]){
    const s=await history(t);
    let n=0;
    const reader=monitor(s.peer,(sql,send)=>{
      if(sql.includes("AS registered")&&++n===2){
        const change=s.db.sql.prepare(`UPDATE snapshot_official SET (attempt,envelope)=
          (SELECT attempt,envelope FROM snapshot_evidence WHERE archive_day=? AND seq=2)
          WHERE archive_day=?`).run(dest,target);
        assert.equal(change.changes,1);
        assert.deepEqual(s.db.sql.prepare("PRAGMA foreign_key_check").all(),[]);
      }
      return send();
    });
    assert.deepEqual(await s.read(reader),{status:"unconfirmed"});
    assert.deepEqual([n,reader.stats.writes],[2,0]);
    assert(["partial","conflict"].includes((await s.read()).status));
  }
});

// A different authentic pointer may be installed for just the official
// read, then restored before the two-day delivery check. Both outer views
// would agree. The authenticated read must use the original package too.
for(const target of [prior,date])test("a transient valid substitute for "+target+" cannot enter the report",async t=>{
  const s=await history(t),sql=s.db.sql;
  const candidate=target===date?s.current:s.yesterday;
  const ctx={...s.authority,...candidate.request,...await snapshotIndexKeys(s.authority)};
  const attempt=await snapshotAttemptKey(ctx);
  const reference=new Uint8Array(await sealLocator(ctx,attempt));
  const original=sql.prepare("SELECT * FROM snapshot_official WHERE archive_day=?").get(target);
  const update=sql.prepare("UPDATE snapshot_official SET attempt=?,envelope=?,reference=? WHERE archive_day=?");
  function set(row){
    assert.equal(update.run(row.attempt,row.envelope,row.reference,target).changes,1);
  }
  const alternate={attempt,envelope:ctx.envelopeId,reference};
  set(alternate);
  const valid=await s.history.official({date:target});
  assert.equal(valid.status,"ok");
  assert.equal(valid.run.prices.games[0].offers[0].priceMinor,target===date?2500:2800);
  set(original);
  let swapped=false,restored=false,reads=0;
  const reader=monitor(s.peer,(statement,send)=>{
    if(statement.includes("AS active,r.edits")&&++reads===(target===date?3:1)){
      set(alternate);
      swapped=true;
    }else if(swapped&&!restored&&statement.includes("snapshot_cleanup_v6")){
      set(original);
      restored=true;
    }
    return send();
  });
  assert.deepEqual(await s.read(reader),{status:"unconfirmed"});
  assert.deepEqual([swapped,restored,reader.stats.writes],[true,true,0]);
  assert.equal((await s.read()).report.entries[0].deltaMinor,-1500);
});
