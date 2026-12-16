import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {authorized} from "../src/access.mjs";
import {vault} from "../src/vault.mjs";
import {site} from "../src/site.mjs";
import worker from "../src/worker.mjs";
const origin="https://games.example.org";
function config(){
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync("schema.sql","utf8"));
  const DB={prepare(sql){
    const st=db.prepare(sql);
    return {bind(...args){return {run:()=>({meta:st.run(...args)}),first:k=>st.get(...args)?.[k]}}};
  }};
  return {ACCESS_AUD:"owner",ACCESS_TEAM_DOMAIN:"test.cloudflareaccess.com",PUBLIC_ORIGIN:origin,
    DB,db,VAULT_KEY:Buffer.alloc(32,55).toString("base64")};
}
test("unsigned requests cannot reach setup or MCP even with a static token",async()=>{
  const env=config();env.MCP_TOKEN="x".repeat(40);
  for(const path of ["/mcp","/setup","/save","/itad/callback"]){
    const r=await worker.fetch(new Request(origin+path,{headers:{Authorization:"Bearer "+env.MCP_TOKEN}}),env);
    assert.equal(r.status,401);
  }
});
test("verify Access signature, audience, issuer, expiry and hostname",async()=>{
  const env=config();
  const keys=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
  const jwk=await crypto.subtle.exportKey("jwk",keys.publicKey);
  const send=async(url,opts)=>{assert.equal(opts.redirect,"manual");return Response.json({keys:[{...jwk,kid:"1"}]});};
  const pack=x=>Buffer.from(JSON.stringify(x)).toString("base64url");
  async function verify(mod={},host=origin,bad=false,cookie=false){
    const data=pack({kid:"1",alg:"RS256"})+"."+pack({sub:"user",aud:["owner"],exp:Date.now()/1000+300,iss:"https://"+env.ACCESS_TEAM_DOMAIN,...mod});
    const sig=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",keys.privateKey,Buffer.from(data));
    const token=data+"."+(bad?"AA":Buffer.from(sig).toString("base64url"));
    const headers=cookie?{Cookie:"other=1; CF_Authorization="+token}:{"Cf-Access-Jwt-Assertion":token};
    return authorized(new Request(host,{headers}),env,send);
  }
  assert(await verify());
  assert(await verify({},origin,false,true));
  assert(!await verify({},origin,true,true));
  for(const change of [{aud:"other"},{exp:1},{iss:"https://other.example"}])assert(!await verify(change));
  assert(!await verify({},"https://other.example"));
  assert(!await verify({},origin,true));
});
test("encrypted storage, atomic state consumption and lock exclusion",async()=>{
  const env=config(),v=await vault(env);
  await v.put("config",{key:"test-secret"});
  assert(!env.db.prepare("select value from vault").get().value.includes("test-secret"));
  assert.equal((await v.get("config")).key,"test-secret");
  await v.put("state:x",{a:1},Date.now()+5000);
  assert.equal((await v.take("state:x")).a,1);
  assert.equal(await v.take("state:x"),null);
  await v.put("state:y",{a:1},1);
  assert.equal(await v.take("state:y"),null);
  await v.lock(async()=>assert.rejects(v.lock(async()=>{}),/busy/));
});
test("owner setup protects writes, hides credentials and binds PKCE to browser",async()=>{
  const env=config();
  const post=(path,from=origin)=>site(new Request(origin+path,{method:"POST",headers:{Origin:from},body:new URLSearchParams({ITAD_CLIENT_ID:"client",ITAD_CLIENT_SECRET:"test-secret"})}),env);
  assert.equal((await post("/save","https://bad.example")).status,403);
  assert.equal((await post("/save")).status,303);
  assert(!(await (await site(new Request(origin+"/setup"),env)).text()).includes("test-secret"));
  const start=await post("/itad/start"),u=new URL(start.headers.get("Location"));
  assert.equal(u.searchParams.get("code_challenge_method"),"S256");
  assert.equal(u.searchParams.get("redirect_uri"),origin+"/itad/callback");
  assert.equal(u.searchParams.get("code_challenge").length,43);
  const callback=origin+"/itad/callback?code=test&state="+u.searchParams.get("state");
  assert.equal((await site(new Request(callback),env)).status,400);
  const req=new Request(callback,{headers:{Cookie:start.headers.get("Set-Cookie").split(";")[0]}});
  const old=globalThis.fetch;
  try{
    globalThis.fetch=async()=>Response.json({access_token:"test-access",refresh_token:"test-refresh"});
    assert.equal((await site(req,env)).status,303);
    assert.equal((await site(req,env)).status,400);
    assert.equal((await (await vault(env)).read()).refresh,"test-refresh");
  } finally {globalThis.fetch=old;}
});

test("connection check requires a same-origin request and does not print secrets",async()=>{
  const env=config();
  const post=from=>site(new Request(origin+"/check",{method:"POST",headers:{Origin:from}}),env);
  assert.equal((await post("https://other.example")).status,403);
  const store=await vault(env);
  await store.put("config",{STEAM_API_KEY:"secret-fixture"});
  const html=await (await post(origin)).text();
  assert.equal(html.split("尚未配置").length-1,5);
  assert(!html.includes("secret-fixture"));
});

test("Access runtime context serves setup, matching only this host and audience",async()=>{
  const env=config();
  const ctx={access:{aud:env.ACCESS_AUD}};
  const req=new Request(origin+"/setup");
  const page=await worker.fetch(req,env,ctx);
  assert.equal(page.status,200);
  assert.match(await page.text(),/STEAM_ID64/);
  assert.equal((await worker.fetch(req,env,{access:{aud:"other"}})).status,401);
  assert.equal((await worker.fetch(new Request("https://other.example/setup"),env,ctx)).status,401);
  const rpc=await worker.fetch(new Request(origin+"/mcp",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})}),env,ctx);
  assert.equal((await rpc.json()).result.tools.length,10);
});
test("client headers cannot manufacture an Access identity",async()=>{
  const env=config();
  const r=await worker.fetch(new Request(origin+"/setup",{headers:{
    "Cf-Access-Authenticated-User-Email":"user@example.org",
    "Cf-Access-Aud":env.ACCESS_AUD,Cookie:"CF_Authorization=bad"
  }}),env,{});
  assert.equal(r.status,401);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert(!/user@example|Authorization=bad/.test(await r.text()));
});

test("privacy browser form submission requires a matching host nonce if Origin is hidden",async()=>{
  const env=config();
  const r=await site(new Request(origin+"/setup"),env);
  assert.equal(r.headers.get("Referrer-Policy"),"same-origin");
  const cookie=r.headers.get("Set-Cookie").split(";")[0];
  const html=await r.text();
  const csrf=html.match(/name="csrf" value="([a-f0-9]+)"/)[1];
  assert.equal(html.split(csrf).length-1,3);
  const post=(path,from,nonce,where="same-origin")=>site(new Request(origin+path,{
    method:"POST",headers:{Cookie:"other=ok; "+cookie,"Sec-Fetch-Site":where,...(from?{Origin:from}:{})},
    body:new URLSearchParams({csrf:nonce,ITAD_CLIENT_ID:"client",ITAD_CLIENT_SECRET:"fixture"})
  }),env);
  assert.equal((await post("/save","null","bad")).status,403);
  assert.equal((await post("/save","https://elsewhere.example",csrf)).status,403);
  assert.equal((await post("/save","null",csrf,"cross-site")).status,403);
  assert.equal(await (await vault(env)).get("config"),null);
  assert.equal((await post("/save","null",csrf)).status,303);
  assert.equal((await (await vault(env)).get("config")).ITAD_CLIENT_ID,"client");
  assert.equal((await post("/check",null,csrf)).status,200);
  assert.equal((await post("/itad/start","null",csrf)).status,303);
});

test("Chrome posts the setup form with a real same-origin header",{
  skip:!process.env.GITHUB_ACTIONS,timeout:30000
},async t=>{
  const {createServer}=await import("node:http");
  const {execFile}=await import("node:child_process");
  const {promisify}=await import("node:util");
  const {mkdtemp,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const profile=await mkdtemp(tmpdir()+"/gs-chrome-");
  const env=config(),ctx={access:{aud:env.ACCESS_AUD}},seen=[];
  const server=createServer(async(req,res)=>{
    if(req.url==="/favicon.ico"){res.writeHead(204);res.end();return;}
    const url=env.PUBLIC_ORIGIN+req.url;
    if(req.method==="POST"){
      let body="";for await(const chunk of req)body+=chunk;
      const reply=await worker.fetch(new Request(url,{method:"POST",headers:req.headers,body}),env,ctx);
      seen.push([req.headers.origin,reply.status]);
      res.end("Done");return;
    }
    const r=await worker.fetch(new Request(url),env,ctx);
    // Use the real markup and referrer policy, adding a test-only auto-submit script.
    res.writeHead(200,{"Content-Type":"text/html","Referrer-Policy":r.headers.get("Referrer-Policy")});
    res.end((await r.text())+'<script>if(document.documentElement.scrollWidth>innerWidth)throw Error("overflow");document.querySelector("[name=ITAD_CLIENT_ID]").value="browser";document.forms[0].submit()</script>');
  });
  t.after(async()=>{server.close();await rm(profile,{recursive:true,force:true,maxRetries:3});});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  env.PUBLIC_ORIGIN="http://127.0.0.1:"+server.address().port;
  await promisify(execFile)("google-chrome",["--headless","--window-size=390,844","--disable-gpu","--no-first-run","--disable-background-networking","--user-data-dir="+profile,"--dump-dom",env.PUBLIC_ORIGIN+"/setup"],{timeout:22000});
  assert.deepEqual(seen,[[env.PUBLIC_ORIGIN,303]]);
  assert.equal((await (await vault(env)).get("config")).ITAD_CLIENT_ID,"browser");
});

test("ITAD callback reports safe stage codes and never echoes the URL, secret or provider text",async()=>{
  const env=config(),v=await vault(env);
  await v.put("config",{ITAD_CLIENT_ID:"example",ITAD_CLIENT_SECRET:"secret-value"});
  const old=globalThis.fetch;
  try{
    for(const [reason,reply] of [
      ["invalid_client",()=>Response.json({error:"invalid_client",error_description:"PRIVATE"},{status:401})],
      ["invalid_grant",()=>Response.json({error:"invalid_grant",error_description:"PRIVATE"},{status:400})],
      ["format",()=>new Response("PRIVATE")],
      ["http",()=>new Response("PRIVATE",{status:503})],
      ["transport",()=>{throw Error("PRIVATE")}]
    ]){
      globalThis.fetch=reply;
      const start=await site(new Request(origin+"/itad/start",{method:"POST",headers:{Origin:origin}}),env);
      const state=new URL(start.headers.get("Location")).searchParams.get("state");
      const req=new Request(origin+"/itad/callback?code=private-code&state="+state,{headers:{Cookie:start.headers.get("Set-Cookie").split(";")[0]}});
      const response=await worker.fetch(req,env,{access:{aud:env.ACCESS_AUD}});
      const html=await response.text();
      assert.equal(response.status,502);
      assert(html.includes("ITAD-"+reason));
      assert(!/PRIVATE|secret-value|private-code/.test(html));
      assert(!html.includes(state));
      assert.equal(await v.read(),null);
    }
  }finally{globalThis.fetch=old;}
});

test("setup diagnostics are owner-only and do not echo secrets",async()=>{
  const env=config(),ctx={access:{aud:env.ACCESS_AUD}};
  const request=()=>new Request(origin+"/setup");
  env.VAULT_KEY="invalid-secret";
  assert.equal((await worker.fetch(request(),env,{})).status,401);
  const r=await worker.fetch(request(),env,ctx);
  assert.equal(r.status,503);
  const html=await r.text();
  assert.match(html,/VAULT_KEY/);
  assert(!html.includes(env.VAULT_KEY));
  env.VAULT_KEY=crypto.randomUUID().replaceAll("-","").repeat(2);
  const v=await vault(env);
  await v.put("config",{STEAM_API_KEY:"hidden-fixture"});
  const ok=await (await worker.fetch(request(),env,ctx)).text();
  assert.match(ok,/还需填写 4 项/);
  assert(!ok.includes("hidden-fixture"));
  env.VAULT_KEY=Buffer.alloc(32,77).toString("base64");
  assert.equal((await worker.fetch(request(),env,ctx)).status,503);
  env.db.exec("DROP TABLE vault");
  assert.match(await (await worker.fetch(request(),env,ctx)).text(),/DB 绑定/);
});
