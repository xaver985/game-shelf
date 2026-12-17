import {deploymentMode} from "../scripts/deploy-args.mjs";
import {spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,readFileSync,rmSync,cpSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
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

test("deployment modes accept only explicit forms, including npm's own dry-run flag",()=>{
  assert.equal(deploymentMode([],{}),"deploy");
  assert.equal(deploymentMode(["--dry-run"],{}),"dry");
  assert.equal(deploymentMode([],{npm_config_dry_run:"true"}),"dry");
  assert.equal(deploymentMode(["--help"],{}),"help");
  assert.throws(()=>deploymentMode([],{npm_config_dryrun:"true"}),/Unexpected/);
  for(const args of [["--dryrun"],["--dry-run","--help"],["--dry-run","--dry-run"],["anything"]])
    assert.throws(()=>deploymentMode(args,{}),/Unexpected/);
});

test("CLI never touches Wrangler on help or invalid args, even for confirmed targets", {skip:process.platform==="win32"}, t=>{
  const dir=mkdtempSync(join(tmpdir(),"gs-deploy-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(resolve("scripts"),join(dir,"scripts"),{recursive:true});
  // There is no real Wrangler on the test PATH and no network call.
  writeFileSync(join(dir,"wrangler"),'#!/bin/sh\necho "$@" >> calls\n',{mode:0o700});
  const log=join(dir,"calls");
  const cli=(script,args,event="deploy")=>{
    const p=spawnSync(process.execPath,[join(dir,"scripts",script),...args],{
      cwd:dir,encoding:"utf8",timeout:5000,env:{PATH:dir,npm_lifecycle_event:event}
    });
    assert.ifError(p.error);
    return p;
  };
  writeFileSync(join(dir,".env.deploy"),Object.entries(cfg).map(([k,v])=>k+"="+v).join("\n"));
  for(const [script,event] of [["deploy.mjs","deploy:managed"],["dispatch.mjs","deploy"],["dispatch.mjs","deploy:button"]]){
    assert.match(cli(script,["--help"],event).stdout,/Usage/);
    assert.notEqual(cli(script,["--dryrun"],event).status,0);
    assert.notEqual(cli(script,["--dry-run","--extra"],event).status,0);
    assert(!existsSync(log));
  }
  const dry=cli("dispatch.mjs",["--dry-run"]);
  assert.equal(dry.status,0,dry.stderr);
  assert.equal(cli("dispatch.mjs",["--dry-run"],"deploy:button").status,0);
  assert.equal(cli("dispatch.mjs",[],"deploy:button").status,0);
  assert.deepEqual(readFileSync(log,"utf8").trim().split("\n"),[
    "deploy --dry-run --config .gameshelf.deploy.json",
    "deploy --dry-run","d1 migrations apply DB --remote","deploy"
  ]);
  assert(!existsSync(join(dir,".gameshelf.deploy.json")));
});
