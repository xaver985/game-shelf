import {test} from "node:test";
import assert from "node:assert/strict";
import {deploy} from "../scripts/deploy.mjs";
const cfg={WORKER_NAME:"games",CONFIRM_WORKER:"games",HOSTNAME_FQDN:"games.example.test",
  ACCESS_TEAM_DOMAIN:"test.cloudflareaccess.com",ACCESS_AUD:"a".repeat(64),
  D1_ID:"00000000-0000-4000-8000-000000000000",D1_NAME:"test"};
test("preflight rejects wrong targets and missing vault before schema and deployment",()=>{
  for(const change of [{CONFIRM_WORKER:"other"},{HOSTNAME_FQDN:"x.workers.dev"},{ACCESS_AUD:""}])
    assert.throws(()=>deploy({...cfg,...change},()=>assert.fail()));
  const log=[];
  assert.throws(()=>deploy(cfg,(cmd,args)=>{log.push([cmd,...args]);return "[]";}),/VAULT_KEY/);
  assert.equal(log.at(-1)[0],"remove");
  assert(!log.flat().includes("d1"));
});
test("dry run and deployment order",()=>{
  for(const dry of [true,false]){
    const log=[];
    deploy(cfg,(cmd,args)=>{log.push([cmd,...args]);return '[{"name":"VAULT_KEY"}]';},dry);
    const config=JSON.parse(log[0][2]);
    assert.equal(config.workers_dev,false);
    assert.equal(config.preview_urls,false);
    assert.equal(config.routes[0].custom_domain,true);
    assert.equal(config.vars.PUBLIC_ORIGIN,"https://"+cfg.HOSTNAME_FQDN);
    assert.deepEqual(log.slice(1,-1).map(x=>x[1]),dry?["deploy"]:["deploy","secret","d1","deploy","scripts/probe.mjs"]);
    assert.equal(log[1][2],"--dry-run");
  }
});
