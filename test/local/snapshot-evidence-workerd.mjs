// The production Worker is never loaded. Each request starts a fresh
// local isolate and gets the same persisted DB, synthetic scope and clock.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {Miniflare} from "miniflare";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {expected,sample} from "../helpers/snapshot-fixture.mjs";
import {longSample} from "../helpers/snapshot-long.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";

const entry=`
import {decodeSnapshot,encodeSnapshot} from "./src/snapshot-codec.mjs";
import {prepareSnapshot,stageSnapshot} from "./src/snapshot-store.mjs";
import {changeSnapshotRevision} from "./src/snapshot-publication.mjs";
import {stageEvidence,listEvidence,readEvidence} from "./src/snapshot-evidence.mjs";
import {monitor} from "./test/helpers/snapshot-monitor.mjs";
import {snapshotHistory} from "./src/snapshot-history.mjs";
import {previewSnapshotRetention} from "./src/snapshot-preview.mjs";

export default {
  async fetch(request,{DB,CONTROL}){
    const {scope,key,date,reportAt}=JSON.parse(CONTROL);
    const ctx={scope,key,date,account:()=>scope.account,clock:()=>reportAt};
    if(request.method==="PUT"){
      const options={...ctx,attemptId:crypto.randomUUID(),reportAt,rowBudget:1024};
      const pack=await prepareSnapshot(decodeSnapshot(await request.text()),options);
      let denied=false,switched=false;
      const stage=monitor(DB,async(sql,execute)=>{
        if(sql.includes("SET ready=1")){
          try{
            await DB.prepare("UPDATE snapshot_attempts SET manifest=zeroblob(110),ready=1 WHERE envelope=?")
              .bind(pack.envelopeId).run();
          }catch(error){denied=error.message.includes("Immutable snapshot metadata");}
          throw Error("paused");
        }
        return execute();
      });
      const saved=await stageEvidence(stage,pack,options);
      const legacy=monitor(DB,async(sql,execute)=>{
        if(sql.includes("SET ready=1")){
          const change=await changeSnapshotRevision(DB,{key,previous:scope.account,next:"B2"});
          switched=change.status==="ok";
        }
        return execute();
      });
      const stale=await stageSnapshot(legacy,pack,options);
      const guarded=await readEvidence(DB,{...ctx,reference:saved.reference});
      const row=await DB.prepare("SELECT ready FROM snapshot_attempts WHERE envelope=?").bind(pack.envelopeId).first();
      return Response.json({status:saved.status,denied,switched,verified:saved.candidate,ready:row.ready,
        legacy:stale.status,read:guarded.status,delivered:!!(stale.run||guarded.run)});
    }
    if(request.method==="POST"){
      const pause=request.headers.has("pause");
      if(!pause){
        const active=await changeSnapshotRevision(DB,{key,previous:null,next:scope.account});
        if(active.status!=="ok")return Response.json({status:active.status});
      }
      const options={...ctx,attemptId:crypto.randomUUID(),reportAt};
      const pack=await prepareSnapshot(decodeSnapshot(await request.text()),options);
      const db=monitor(DB,(sql,execute)=>{
        if(pause&&sql.includes("SET ready=1"))throw Error("paused");
        return execute();
      });
      const {status,ready,sequence}=await stageEvidence(db,pack,options);
      return Response.json({status,ready,sequence,parts:pack.blocks.length,calls:db.stats});
    }
    if(request.headers.has("history")){
      const reader=monitor(DB);
      const history=snapshotHistory(reader,ctx);
      const page=await history.list({date,limit:1});
      if(!page.nextCursor)return Response.json({status:"missing_page"});
      const next=await history.list({date,limit:1,cursor:page.nextCursor});
      const preview=await previewSnapshotRetention(reader,ctx,{limit:1});
      if(!preview.nextCursor)return Response.json({status:"missing_preview"});
      const auth={...ctx,clock:()=>reportAt+30*86400000};
      const stale=await snapshotHistory(reader,auth).recover({date,reference:page.items[0].reference});
      const again=await previewSnapshotRetention(reader,auth,{limit:1,cursor:preview.nextCursor});
      return Response.json({status:next.status,sequence:next.items[0].sequence,stale:stale.status,
        preview:again.status,writes:reader.stats.writes});
    }
    const pages=monitor(DB);
    let cursor,reference;
    const states=[];
    do{
      const page=await listEvidence(pages,{...ctx,limit:1,cursor});
      if(page.status!=="ok"||page.items.length!==1)return Response.json({status:page.status});
      const item=page.items[0];
      states.push(item.state);
      if(!cursor){
        const paused=await readEvidence(pages,{...ctx,reference:item.reference});
        if(paused.status!=="ok"||paused.ready!==false)return Response.json({status:"invalid"});
      }
      reference=item.reference;
      cursor=page.nextCursor;
    }while(cursor&&states.length<3);
    const db=monitor(DB);
    const result=await readEvidence(db,{...ctx,reference});
    if(result.status!=="ok")return Response.json({status:result.status});
    const {run}=result;
    const data=new TextEncoder().encode(encodeSnapshot(run));
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)));
    const maps=[run.mapping,run.list.byGame,run.ownership.byGame,run.ownership.evidence].every(m=>m instanceof Map);
    return Response.json({status:result.status,states,maps,digest,ready:result.ready,
      games:run.prices.games.length,offers:run.prices.coverage.validOffers,pages:pages.stats,read:db.stats});
  }
};`;

test("workerd reopens a pending and a ready round from two previous isolates",{timeout:240000},async t=>{
  const {outputFiles}=await build({bundle:true,write:false,platform:"browser",format:"esm",
    stdin:{contents:entry,resolveDir:fileURLToPath(new URL("../../",import.meta.url))}});
  const reportAt=Date.now(),date=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(reportAt);
  const body=Buffer.from(encodeSnapshot(await longSample(reportAt)));
  const small=encodeSnapshot(await sample({now:reportAt,wishes:[2],waitlist:[]}));
  const d1Persist=await mkdtemp(join(tmpdir(),"gs-isolate-evidence-"));
  const options={script:outputFiles[0].text,modules:true,cf:false,compatibilityDate:"2025-10-01",
    d1Persist,d1Databases:{DB:"local-evidence-isolate"},
    bindings:{CONTROL:JSON.stringify({scope:expected.scope,date,reportAt,key:"X7Ab".repeat(16)})},
    outboundService:()=>Response.error()};
  async function request(init,install=false){
    const mf=new Miniflare(options);
    try{
      await mf.ready;
      const db=await mf.getD1Database("DB");
      if(install)await installSchema(db);
      const start=performance.now();
      const response=await mf.dispatchFetch("https://offline.invalid/",init);
      assert.equal(response.status,200);
      const result=await response.json();
      assert.equal(result.status,"ok");
      const ms=Math.round(performance.now()-start);
      const row=await db.prepare("SELECT date('now','+8 hours') today,sum(ready) done FROM snapshot_attempts").first();
      assert.equal(row.done,1);
      return {...result,ms,date:row.today};
    }finally{await mf.dispose();}
  }
  try{
    const write=await request({method:"POST",body},true);
    assert.deepEqual([write.parts,write.sequence,write.ready],[7,1,true]);
    const pause=await request({method:"POST",body:small,headers:{pause:"yes"}});
    assert.deepEqual([pause.sequence,pause.ready],[2,false]);
    const {digest,...cold}=await request();
    assert.deepEqual(cold.states,["staging","ready_unverified"]);
    assert.deepEqual([cold.maps,cold.ready,cold.games,cold.offers],[true,true,930,4180]);
    assert.equal(cold.pages.writes+cold.read.writes,0);
    assert.deepEqual(digest,Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body))));
    const history=await request({headers:{history:"yes"}});
    assert.deepEqual([history.sequence,history.stale,history.preview,history.writes],
      [1,"expired","restart_required",0]);
    t.diagnostic("workerd history "+JSON.stringify(history));
    const guards=await request({method:"PUT",body:small});
    assert(guards.denied&&guards.switched&&guards.verified);
    assert.deepEqual([guards.ready,guards.legacy,guards.read,guards.delivered],[0,"write_failed","account_changed",false]);
    t.diagnostic("workerd guards "+JSON.stringify(guards));
    t.diagnostic("workerd evidence "+JSON.stringify({write,pause,cold,bytes:body.length}));
  }finally{await rm(d1Persist,{recursive:true,force:true});}
});
