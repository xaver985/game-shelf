// Pure config generation. Intercept the first serialized settings without
// running any command, touching a target or using a local environment file.
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {parseEnv} from "node:util";
import {deploy} from "../scripts/deploy.mjs";
import {historyPlan,staticDeployment} from "../scripts/history-crons.mjs";

const read=p=>readFileSync(p,"utf8");
const daily="45 0 * * *",weekly="17 12 * * 1";
const cfg={WORKER_NAME:"fiction",HOSTNAME_FQDN:"fiction.invalid",
  ACCESS_TEAM_DOMAIN:"fiction.cloudflareaccess.com",ACCESS_AUD:"a".repeat(64),
  D1_ID:"00000000-0000-0000-0000-000000000000",D1_NAME:"fiction"};
function settings(path,mode,others){
  const source=path&&read(path),target=source?source.match(/^name = "([^"]+)"$/m)[1]:cfg.WORKER_NAME;
  const params=parseEnv("HISTORY_MODE="+mode+"\nHISTORY_CRON_WORKER="+target+
    "\nHISTORY_OTHER_CRONS='"+JSON.stringify(others)+"'");
  const stop=Symbol();
  let output;
  function capture(action,[file,text]){
    assert.equal(action,"write");
    assert.equal(file,path?".gameshelf.history.toml":".gameshelf.deploy.json");
    output=text;
    throw stop;
  }
  try{
    if(path){
      const file=path.replace(".example","");
      staticDeployment({...params,HISTORY_TEMPLATE:file},p=>{assert.equal(p,file);return source;},capture,true);
    }else deploy({...cfg,...params},capture,true);
    assert.fail("Missing rendered settings");
  }catch(e){if(e!==stop)throw e;}
  assert(!output.includes("HISTORY_OTHER_CRONS")&&!output.includes("HISTORY_CRON_WORKER"));
  if(!path){
    const {triggers,vars}=JSON.parse(output);
    return [triggers.crons,vars.HISTORY_MODE,vars.HISTORY_RETRY];
  }
  assert(output.includes("[vars]\nHISTORY_MODE"));
  const crons=JSON.parse(output.match(/^\[triggers\]\ncrons = (.+)$/m)[1]);
  return [crons,output.match(/^HISTORY_MODE = "(\w+)"$/m)[1],output.match(/^HISTORY_RETRY = "(\w+)"$/m)?.[1]];
}
for(const path of [null,"wrangler.toml","wrangler.access.example.toml"]){
  const name=path??"generated";
  for(const other of [[],[weekly],[weekly,"0 9 * * MON-FRI"]])
    test("Cron config: "+name+" with "+other.length+" unrelated schedules",()=>{
      const enabled=[[...other,daily],"daily","bounded"];
      assert.deepEqual(settings(path,"daily",other),enabled);
      assert.deepEqual(settings(path,"daily",other),enabled);
      for(const mode of ["read","off"])assert.deepEqual(settings(path,mode,other),[other,mode,undefined]);
    });
}

test("Cron config: defaults and mode-only settings never replace a remote list",()=>{
  assert.deepEqual(historyPlan("fiction",{}),{vars:{}});
  for(const mode of ["read","off","daily"])assert.deepEqual(historyPlan("fiction",{HISTORY_MODE:mode}),
    {vars:{HISTORY_MODE:mode}});
  for(const file of ["wrangler.toml","wrangler.access.example.toml"])
    assert.doesNotMatch(read(file),/^(?:\[triggers\]|crons\s*=|HISTORY_)/m);
});

test("Cron config: require the correct owner, mode and an explicit complete inventory",()=>{
  const good={HISTORY_MODE:"daily",HISTORY_CRON_WORKER:"fiction",HISTORY_OTHER_CRONS:"[]"};
  for(const change of [{HISTORY_MODE:undefined},{HISTORY_CRON_WORKER:"another"},
    ...[undefined,"",JSON.stringify([daily]),JSON.stringify([weekly,weekly])].map(HISTORY_OTHER_CRONS=>({HISTORY_OTHER_CRONS}))])
    assert.throws(()=>historyPlan("fiction",{...good,...change}));
});

test("Cron config: reject mixed static inventories and unresolved example targets",()=>{
  const cfg=parseEnv(read("history.example.env"));
  const source=read("wrangler.toml");
  const fail=()=>assert.fail("must not emit a config");
  assert.throws(()=>staticDeployment(cfg,()=>source,fail,true),/Confirm/);
  const selected={...cfg,HISTORY_CRON_WORKER:"gameshelf-managed",HISTORY_OTHER_CRONS:"[]"};
  assert.throws(()=>staticDeployment(selected,()=>"[triggers]\ncrons = []\n"+source,fail,true),/Reconcile/);
});
