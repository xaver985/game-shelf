import {test} from "node:test";
import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {sealSnapshot} from "../src/snapshot-envelope.mjs";
import {prepareSnapshot,readSnapshot,stageSnapshot} from "../src/snapshot-store.mjs";
import {expected,sample} from "./helpers/snapshot-fixture.mjs";
import {snapshotDb} from "./helpers/snapshot-db.mjs";

async function setup(t){
  const db=snapshotDb(t),options={...expected,key:"X7z2".repeat(16),attemptId:crypto.randomUUID(),
    rowBudget:1024,account:()=>expected.scope.account};
  const pack=await prepareSnapshot(await sample(),options);
  const read={...options,envelopeId:pack.envelopeId};
  return {db,pack,options,read};
}

// Inject failures on either side of the actual SQL statement. A lost
// acknowledgement may have committed and must not be assumed to mean rollback.
function intercept(db,hook){
  return {prepare(sql){
    return {bind(...args){
      const statement=db.prepare(sql).bind(...args);
      const call=method=>hook(sql,method,()=>statement[method]());
      return {run:()=>call("run"),all:()=>call("all")};
    }};
  }};
}
const status=async(p,s)=>assert(isDeepStrictEqual(await p,{status:s}),"expected only "+s);
const crash=()=>{throw Error("private-transport-detail");};
const count=(db,table)=>db.sql.prepare("SELECT count(*) n FROM "+table).get().n;

for(const after of [false,true]){
  test("a write fails "+(after?"after":"before")+" committing at every boundary and the same package resumes",async t=>{
    const {db,pack,read}=await setup(t);
    for(let stop=0;stop<pack.blocks.length+2;stop++){
      db.sql.exec("DELETE FROM snapshot_blocks; DELETE FROM snapshot_attempts");
      let writes=0;
      const broken=intercept(db,async(sql,method,next)=>{
        if(method==="run"&&writes++===stop){
          if(after)await next();
          crash();
        }
        return next();
      });
      await status(stageSnapshot(broken,pack,read),"write_failed");
      assert.equal(writes,stop+1);
      const check=await readSnapshot(db,read);
      assert.equal(check.status,stop===0&&!after?"missing":after&&stop===pack.blocks.length+1?"ok":"incomplete");
      assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
      assert.equal((await readSnapshot(db,read)).status,"ok");
      assert.equal(count(db,"snapshot_blocks"),pack.blocks.length);
    }
  });
}

test("failure during verification never marks a partial package ready or exposes a run",async t=>{
  const {db,pack,read}=await setup(t);
  const failed=intercept(db,(sql,method,next)=>method==="all"&&/payload/i.test(sql)?crash():next());
  await status(stageSnapshot(failed,pack,read),"read_failed");
  await status(readSnapshot(db,read),"incomplete");
  assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
  await status(readSnapshot(failed,read),"read_failed");
  for(const result of [undefined,{success:false,results:[]},{success:true}]){
    const bad=intercept(db,()=>result);
    await status(readSnapshot(bad,read),"read_failed");
    await status(stageSnapshot(bad,pack,read),"write_failed");
  }
});

test("revision changes at SQL boundaries stop all further requests and suppress delivery",async t=>{
  const {db,pack,read}=await setup(t);
  for(const when of ["reservation","block","readback","ready","last read"]){
    db.sql.exec("DELETE FROM snapshot_blocks; DELETE FROM snapshot_attempts");
    if(when==="last read")assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
    let changed=false,late=0,reads=0;
    const switched=intercept(db,async(sql,method,next)=>{
      if(changed)late++;
      const out=await next();
      if(when==="reservation"&&/INSERT INTO snapshot_attempts/i.test(sql)||
        when==="block"&&/INSERT INTO snapshot_blocks/i.test(sql)||
        when==="readback"&&method==="all"&&/payload/i.test(sql)||
        when==="ready"&&/UPDATE snapshot_attempts/i.test(sql)||
        when==="last read"&&out.results?.[0]?.payload&&++reads===pack.blocks.length)changed=true;
      return out;
    });
    const options={...read,account:()=>changed?"revision-B":read.scope.account};
    await status(when==="last read"?readSnapshot(switched,options):stageSnapshot(switched,pack,options),"account_changed");
    assert(changed);
    assert.equal(late,0);
    for(const account of ["revision-B","revision-A-again"]){
      await status(readSnapshot(db,{...read,scope:{...read.scope,account},account:()=>account}),"missing");
    }
  }
});

test("the reader checks D1 arrays before conversion and honors bounded view offsets",async t=>{
  const {db,pack,read}=await setup(t);
  assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
  function convert(fn){
    const binding=intercept(db,async(sql,method,next)=>{
      const result=await next();
      for(const row of result.results){
        for(const name of ["manifest","payload"])if(row[name] instanceof Uint8Array)row[name]=fn(row[name]);
      }
      return result;
    });
    return readSnapshot(binding,read);
  }
  for(const fn of [b=>[...b],b=>b.slice().buffer,b=>Buffer.concat([Buffer.alloc(7),b,Buffer.alloc(1)]).subarray(7,-1),
    b=>new Uint8Array([9,...b,8]).subarray(1,-1)]){
    assert.equal((await convert(fn)).status,"ok");
  }
  for(const bad of [null,-1,256,NaN,1.5,Infinity,"1",false,undefined]){
    await status(convert(b=>{const a=[...b];a[0]=bad;return a;}),"corrupt");
  }
  for(const fn of [b=>{const a=[...b];delete a[0];return a;},b=>[...b,0],b=>b.slice(1).buffer,
    b=>new Uint16Array(b),()=>null,()=>new Array(2000001)]){
    await status(convert(fn),"corrupt");
  }
});

test("ready rows cannot hide missing, extra, misplaced or damaged evidence, even on retry",async t=>{
  const {db,pack,read}=await setup(t);
  for(const fault of [
    "DELETE FROM snapshot_blocks WHERE part=0",
    "UPDATE snapshot_blocks SET part=39 WHERE part=0",
    "UPDATE snapshot_blocks SET payload=zeroblob(length(payload)) WHERE part=1",
    "UPDATE snapshot_blocks SET payload=substr(payload,1,length(payload)-1) WHERE part=0",
    "UPDATE snapshot_blocks SET payload=(SELECT payload FROM snapshot_blocks WHERE part=1) WHERE part=0",
    "INSERT INTO snapshot_blocks SELECT attempt,envelope,39,payload FROM snapshot_blocks WHERE part=0",
    "UPDATE snapshot_attempts SET manifest=zeroblob(110)",
    "UPDATE snapshot_attempts SET parts=parts+1",
    "UPDATE snapshot_attempts SET archive_day='2036-02-30'",
    "UPDATE snapshot_blocks SET part=39 WHERE part=0; UPDATE snapshot_blocks SET part=0 WHERE part=1; UPDATE snapshot_blocks SET part=1 WHERE part=39"
  ]){
    db.sql.exec("DELETE FROM snapshot_blocks; DELETE FROM snapshot_attempts");
    assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
    db.sql.exec(fault);
    await status(readSnapshot(db,read),"corrupt");
    await status(stageSnapshot(db,pack,read),"corrupt");
  }
});

test("the supplied package and identity are pinned and invalid packages cannot claim an ID",async t=>{
  const {db,pack,read}=await setup(t);
  const bad=structuredClone(pack);
  bad.blocks.at(-1)[55]^=1;
  await status(stageSnapshot(db,bad,read),"invalid");
  assert.equal(count(db,"snapshot_attempts"),0);
  const input=structuredClone(pack),settings={...read,scope:{...read.scope}};
  input.blocks.reverse();
  const pending=stageSnapshot(db,input,settings);
  input.manifest.fill(0);
  input.blocks[0].fill(0);
  settings.scope.account="changed";
  settings.attemptId="changed";
  assert.equal((await pending).status,"ok");
  const result=await readSnapshot(db,read);
  assert(result.candidate);
});

test("hidden or lazy package and scope fields cannot become trusted data during a copy",async t=>{
  const {db,pack,read}=await setup(t);
  let accessed=0;
  for(const field of ["scope","package","blocks"]){
    const input=structuredClone(pack),options={...read,scope:{...read.scope}};
    const [obj,name]=field==="scope"?[options.scope,"account"]:field==="package"?[input,"manifest"]:[input.blocks,0];
    const value=obj[name];
    Object.defineProperty(obj,name,{get(){accessed++;return value;}});
    await status(stageSnapshot(db,input,options),"invalid");
    Object.defineProperty(obj,name,{value});
    Object.defineProperty(obj,"hidden",{value:true});
    await status(stageSnapshot(db,input,options),"invalid");
  }
  assert.equal(accessed,0);
  assert.equal(count(db,"snapshot_attempts"),0);
});

test("a retained partial package blocks a competing reseal even before it is ready",async t=>{
  const {db,pack,read,options}=await setup(t);
  let n=0;
  const stop=intercept(db,(sql,method,next)=>method==="run"&&++n===3?crash():next());
  await status(stageSnapshot(stop,pack,read),"write_failed");
  const other=await prepareSnapshot(await sample(),options);
  await status(stageSnapshot(db.second(),other,options),"conflict");
  assert.equal(count(db,"snapshot_blocks"),1);
  await status(readSnapshot(db,read),"incomplete");
  assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
});

test("bounded staging rejects large legacy rows and excessive part counts without touching SQL",async t=>{
  const {db,options}=await setup(t);
  const run=await sample();
  run.prices.games[0].offers[0].productId="x".repeat(525000);
  const bundle=await sealSnapshot(run,{...options,rowBudget:2000000});
  const envelopeId=Buffer.from(await crypto.subtle.digest("SHA-256",bundle.manifest)).toString("hex");
  await status(stageSnapshot(db,{...bundle,envelopeId},options),"invalid");
  await assert.rejects(prepareSnapshot(run,{...options,rowBudget:524289}),{message:"Invalid snapshot attempt"});
  await assert.rejects(prepareSnapshot(run,{...options,rowBudget:13000}),{message:"Invalid snapshot attempt"});
  assert.equal(count(db,"snapshot_attempts"),0);
});

test("only opaque identities reach SQLite and an excessive declared volume stops before any data read",async t=>{
  const {db,pack,read}=await setup(t);
  assert.equal((await stageSnapshot(db,pack,read)).status,"ok");
  const row=db.sql.prepare("SELECT * FROM snapshot_attempts").get();
  assert(/^[0-9a-f]{64}$/.test(row.attempt)&&row.envelope===pack.envelopeId);
  const fields=Object.values(row).filter(x=>typeof x==="string");
  assert(![read.scope.account,read.key,read.attemptId].some(value=>fields.some(s=>s.includes(value))));
  assert(!Object.hasOwn(row,"candidate"));
  const manifest=row.manifest,view=new DataView(manifest.buffer,manifest.byteOffset);
  view.setUint32(18,13);
  view.setUint32(22,6*1024*1024+1);
  view.setUint32(26,523970);
  view.setUint32(30,13);
  const envelopeId=Buffer.from(await crypto.subtle.digest("SHA-256",manifest)).toString("hex");
  db.sql.exec("DELETE FROM snapshot_blocks");
  db.sql.prepare("UPDATE snapshot_attempts SET envelope=?,manifest=?,parts=13").run(envelopeId,manifest);
  let calls=0;
  const measured=intercept(db,(sql,method,next)=>{calls++;return next();});
  await status(readSnapshot(measured,{...read,envelopeId}),"corrupt");
  assert.equal(calls,1);
});

test("the actual SQLite table records fit the row allowances with maximum-width opaque keys",t=>{
  for(const budget of [524288,262144]){
    const {sql}=snapshotDb(t),max=budget-256;
    const ids=["a".repeat(64),"b".repeat(64)];
    const insert=sql.prepare(`INSERT INTO snapshot_attempts
      VALUES(?,?,'2036-03-01',1,40,zeroblob(110),0,8640000000000000)`);
    insert.run(...ids);
    for(const key of ["x".repeat(64),"c".repeat(65),"中".repeat(64),"c".repeat(63)+"\\0","c".repeat(63)+"\0"])
      assert.throws(()=>insert.run(key,ids[1]),/CHECK/);
    const write=sql.prepare("INSERT INTO snapshot_blocks VALUES(?,?,39,zeroblob(?))");
    assert.throws(()=>write.run(...ids,524033),/CHECK/);
    write.run(...ids,max);
    // dbstat is optional in some system builds of SQLite. The constraints
    // above are always checked, even on builds without this extension.
    if(sql.prepare("SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB') enabled").get().enabled){
      const payload=name=>sql.prepare("SELECT max(mx_payload) n FROM dbstat WHERE name=?").get(name).n;
      const dataRow=payload("snapshot_blocks"),rootRow=payload("snapshot_attempts");
      assert(dataRow>max&&dataRow<=budget&&rootRow<=366);
      t.diagnostic("sqlite-record "+JSON.stringify({budget,max,dataRow,rootRow}));
    }
  }
});
