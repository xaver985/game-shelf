import test from "node:test";
import {messages,translate} from "../src/i18n.mjs";
import {setupView} from "../src/setup-view.mjs";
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
  assert.equal(new Set(tools.map(t=>t.name)).size,15);
  assert(tools.every(t=>t.annotations.readOnlyHint&&!t.annotations.destructiveHint));
  for(const path of ["README.md","README.zh-CN.md","CHANGELOG.md"])
    assert(readFileSync(path,"utf8").includes(version));
});

test("both languages render the manifest version and include every setup and error string",async()=>{
  const {version}=JSON.parse(readFileSync("package.json"));
  for(const [key,pair] of Object.entries(messages)){
    assert.deepEqual(Object.keys(pair),["zh","en"],key);
    assert.equal(typeof pair.zh,typeof pair.en);
    assert(pair.zh&&pair.en);
  }
  for(const lang of ["en","zh"]){
    const url=new URL("https://example.org/setup?lang="+lang);
    const ui=setupView(new Request(url),url,{});
    const html=await ui.setup({},false,url.origin,"nonce").text();
    assert(html.includes("GAMESHELF / "+version));
    assert(html.includes(translate(lang).heading));
    assert(!html.includes("undefined"));
  }
  const workflow=readFileSync(".github/workflows/test.yml","utf8");
  assert(workflow.includes("gameshelf-source.zip package.json"));
  assert(workflow.includes('test "$RELEASE_MESSAGE" = "Release GameShelf MCP v$version"'));
});

test("both tool tables cover the entire public API with valid JSON argument names",()=>{
  for(const file of ["README.md","README.zh-CN.md"]){
    const entries=[...readFileSync(file,"utf8").matchAll(/^\| `(\w+)` \| `(\{.*?\})` \|/gm)];
    assert.deepEqual(entries.map(m=>m[1]).sort(),tools.map(t=>t.name).sort());
    for(const [,name,json] of entries){
      const args=JSON.parse(json);
      const {properties,required}=tools.find(t=>t.name===name).inputSchema;
      assert(Object.keys(args).every(k=>Object.hasOwn(properties,k)));
      assert(required.every(k=>Object.hasOwn(args,k)));
    }
  }
});

test("local smoke prints only status by default and numeric counters with --metrics",()=>{
  const script=`
    globalThis.fetch=async url=>Response.json(url.includes("lookup")?{"app/620":"aaaa0000-0000-4000-8000-000000000001"}:
      [{id:"aaaa0000-0000-4000-8000-000000000001",deals:[{price:{amount:1,currency:"CNY"},cut:50,url:"private-url"}]}]);
    await import("./smoke.mjs");
  `;
  for(const metrics of [false,true]){
    const child=spawnSync(process.execPath,["--input-type=module","-e",script,"--","smoke",...(metrics?["--metrics"]:[])],
      {env:{ITAD_API_KEY:"private-key",ITAD_ACCESS_TOKEN:"private-token"},encoding:"utf8",timeout:10000});
    assert.equal(child.status,0,child.stderr);
    const lines=child.stdout.trim().split("\n");
    assert.equal(lines[0],"steam_prices OK");
    assert.equal(lines.length,metrics?2:1);
    if(metrics)assert.equal(JSON.parse(lines[1].split(" metrics ")[1]).requests,2);
    assert(!/private/.test(child.stdout+child.stderr));
  }
});
