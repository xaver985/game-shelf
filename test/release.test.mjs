import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {rpc,tools} from "../src/core.mjs";
import {spawnSync} from "node:child_process";

test("release version and stdio discovery agree",async()=>{
  const {version}=JSON.parse(readFileSync("package.json"));
  const q={jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18"}};
  assert.equal((await rpc(q,{})).result.serverInfo.version,version);
  const input=[q,{...q,id:2,method:"tools/list"}].map(x=>JSON.stringify(x)).join("\n")+"\n";
  const child=spawnSync(process.execPath,["src/stdio.mjs"],{input,encoding:"utf8",timeout:5000,env:{}});
  assert.ifError(child.error);
  assert.equal(child.status,0);
  const [init,list]=child.stdout.trim().split("\n").map(x=>JSON.parse(x).result);
  assert.equal(init.serverInfo.version,version);
  assert.deepEqual(list.tools,tools);
  assert.equal(new Set(tools.map(t=>t.name)).size,14);
  assert(tools.every(t=>t.annotations.readOnlyHint&&!t.annotations.destructiveHint));
  for(const path of ["README.md","README.zh-CN.md","src/setup-view.mjs","CHANGELOG.md",".github/workflows/test.yml"])
    assert(readFileSync(path,"utf8").includes(version));
});
