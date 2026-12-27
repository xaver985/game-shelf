// Local isolate only. Bundle the actual modules in memory with Wrangler's
// installed esbuild. The application Worker and its configuration stay out.
import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {Miniflare} from "miniflare";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {longSample} from "../helpers/snapshot-long.mjs";
import {deal,expected,id,sample} from "../helpers/snapshot-fixture.mjs";
import {installSchema} from "../helpers/snapshot-schema.mjs";

const entry=`
import {decodeSnapshot,encodeSnapshot} from "./src/snapshot-codec.mjs";
import {prepareSnapshot,stageSnapshot} from "./src/snapshot-store.mjs";
import {changeSnapshotRevision,publishSnapshot,readOfficialSnapshot} from "./src/snapshot-publication.mjs";

export default {
  async fetch(request,{DB,CONTROL}){
    const {scope,key,date,reportAt}=JSON.parse(CONTROL);
    const ctx={scope,key,date,account:()=>scope.account,clock:()=>reportAt};
    const calls={read:0,write:0},claims=[];
    const db={prepare(sql){
      const statement=DB.prepare(sql);
      return {bind(...params){
        const bound=statement.bind(...params);
        return {
          all(){calls.read++;return bound.all();},
          async run(){
            calls.write++;
            const result=await bound.run();
            if(sql.includes("INSERT INTO snapshot_official")&&result.success)claims.push(result.meta.changes);
            return result;
          }
        };
      }};
    }};
    if(request.method==="POST"){
      const activation=await changeSnapshotRevision(db,{key,previous:null,next:scope.account});
      if(activation.status!=="ok")return Response.json({phase:"activate",status:activation.status});
      const options={...ctx,reportAt,attemptId:crypto.randomUUID()};
      const pack=await prepareSnapshot(decodeSnapshot(await request.text()),options);
      const saved=await stageSnapshot(db,pack,options);
      if(saved.status!=="ok"||!saved.candidate)return Response.json({phase:"stage",status:saved.status});
      const result=await publishSnapshot(db,{...ctx,attemptId:options.attemptId,envelopeId:pack.envelopeId});
      return Response.json({phase:"publish",status:result.status,parts:pack.blocks.length,calls,claims});
    }
    const result=await readOfficialSnapshot(db,ctx);
    if(result.status!=="ok")return Response.json({phase:"read",status:result.status});
    const data=new TextEncoder().encode(encodeSnapshot(result.run));
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)));
    return Response.json({phase:"read",status:result.status,candidate:result.candidate,
      games:result.run.prices.games.length,offers:result.run.prices.coverage.validOffers,digest,calls});
  }
};`;

async function exercise(t,yesterday){
  const {outputFiles}=await build({bundle:true,write:false,platform:"browser",format:"esm",
    stdin:{contents:entry,resolveDir:fileURLToPath(new URL("../../",import.meta.url))}});
  const reportAt=Date.now()-(yesterday?86400000:0);
  const date=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(reportAt);
  const run=yesterday?await sample({now:reportAt,wishes:[1],waitlist:[],prices:[{id:id(1),deals:[deal(1)]}]}):
    await longSample(reportAt);
  const body=Buffer.from(encodeSnapshot(run));
  const d1Persist=await mkdtemp(join(tmpdir(),"gameshelf-isolate-"));
  const options={script:outputFiles[0].text,modules:true,cf:false,compatibilityDate:"2025-10-01",
    d1Persist,d1Databases:{DB:"test-isolate"},
    bindings:{CONTROL:JSON.stringify({scope:expected.scope,date,reportAt,key:"X7Ab".repeat(16)})},
    outboundService:()=>Response.error()};
  // Measure from the host. The isolate clock can be frozen between I/O calls.
  async function execute(init){
    const mf=new Miniflare(options);
    try{
      await mf.ready;
      const db=init&&await mf.getD1Database("DB");
      if(init)await installSchema(db);
      const start=performance.now();
      const response=await mf.dispatchFetch("https://offline.invalid/",init);
      assert.equal(response.status,200);
      const result=await response.json();
      const ms=Math.round(performance.now()-start);
      // The fixture controls only JavaScript time. Check the actual D1 day
      // and persisted row count outside the isolate's measured workload.
      if(init){
        const row=await db.prepare(`SELECT date('now','+8 hours') AS today,
          date('now','+8 hours','-1 day') AS prior,count(*) AS n FROM snapshot_official`).first();
        assert.equal(date,yesterday?row.prior:row.today);
        assert.equal(row.n,yesterday?0:1);
      }
      return {...result,ms};
    }finally{await mf.dispose();}
  }
  try{
    const {claims,...write}=await execute({method:"POST",body});
    assert.equal(write.phase,"publish");
    assert.deepEqual(claims,[yesterday?0:1]);
    if(yesterday){
      assert.equal(write.status,"unconfirmed");
      assert.equal((await execute()).status,"missing");
      return;
    }
    assert.equal(write.status,"published",write.phase);
    const {digest,...read}=await execute();
    assert.equal(read.status,"ok");
    assert.equal(read.candidate,true);
    assert.deepEqual([read.games,read.offers],[930,4180]);
    assert.deepEqual(digest,Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body))));
    t.diagnostic("workerd-local "+JSON.stringify({write,read,bytes:body.length}));
  }finally{await rm(d1Persist,{recursive:true,force:true});}
}

test("workerd runs publication and cold verification inside separate local isolates",{timeout:240000},
  t=>exercise(t,false));
test("workerd reaches the conditional insert but cannot backfill yesterday against D1's real clock",
  t=>exercise(t,true));
