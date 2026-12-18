import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp,rm,writeFile,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {localStore} from "../src/local-store.mjs";
import {tokenProvider,exchange,loginRequired} from "../src/oauth.mjs";
import {rpc,tools} from "../src/core.mjs";

const env={ITAD_CLIENT_ID:"client",ITAD_CLIENT_SECRET:"secret"};
const old={access:"old",refresh:"original",client:"client",expires:1};
const ok=(data,status=200)=>Response.json(data,{status});
const call={jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"collection"}};
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),"gameshelf-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"token");
  const store=localStore(file);
  await store.write(old);
  return {store,file};
}

test("code exchange preserves PKCE and normalizes expiration",async()=>{
  const token=await exchange(env,{grant_type:"authorization_code",code_verifier:"proof"},async(url,o)=>{
    assert.equal(url,"https://isthereanydeal.com/oauth/token/");
    assert.equal(new URLSearchParams(o.body).get("code_verifier"),"proof");
    assert.equal(o.redirect,"manual");
    return ok({access_token:"first",expires_in:600});
  },()=>1000);
  assert.equal(token.expires,601000);
  assert.equal(token.refresh,null);
});
test("concurrent consumers rotate once and persist owner-only credentials",async t=>{
  const {store,file}=await fixture(t);
  let count=0;
  const send=async(url,o)=>{
    count++; assert.equal(new URLSearchParams(o.body).get("refresh_token"),"original");
    assert.equal(new URLSearchParams(o.body).get("grant_type"),"refresh_token");
    return ok({access_token:"next",refresh_token:"rotated",expires_in:3600});
  };
  const get=tokenProvider(env,store,send);
  assert.deepEqual(await Promise.all([get(),get(),get()]),["next","next","next"]);
  assert.equal(count,1);
  assert.equal((await store.read()).refresh,"rotated");
  if(process.platform!=="win32")assert.equal((await stat(file)).mode&0o777,0o600);
});
test("401 refreshes once, retains the original refresh token if omitted",async t=>{
  const {store}=await fixture(t);
  await store.write({...old,expires:null});
  const getAccess=tokenProvider(env,store,async()=>ok({access_token:"new"}));
  const seen=[];
  const result=await rpc(call,{getAccess},async(url,o)=>{
    seen.push(o.headers.Authorization);
    return seen.length===1?ok({},401):ok([]);
  });
  assert.deepEqual(seen,["Bearer old","Bearer new"]);
  assert.equal((await store.read()).refresh,"original");
  assert.equal(JSON.parse(result.result.content[0].text).total,0);
});
test("second 401 stops and 403 never refreshes",async t=>{
  for(const status of [401,403]){
    const {store}=await fixture(t);
    await store.write({...old,expires:null});
    let n=0,attempts=0;
    const getAccess=tokenProvider(env,store,async()=>{n++;return ok({access_token:"next"})});
    const result=await rpc(call,{getAccess},async()=>{attempts++;return ok({},status)});
    assert.equal(result.result.isError,true);
    assert.equal(n,status===401?1:0);
    assert.equal(attempts,n+1);
  }
});
test("invalid_grant prompts once and never echoes provider diagnostics",async t=>{
  const {store}=await fixture(t);
  let count=0;
  const getAccess=tokenProvider(env,store,async()=>{
    count++;return ok({error:"invalid_grant",error_description:"SECRET"},400);
  });
  for(let i=0;i<2;i++){
    const out=await rpc(call,{getAccess},async()=>assert.fail());
    assert.equal(out.result.content[0].text,loginRequired);
    assert(!JSON.stringify(out).includes("SECRET"));
  }
  assert.equal(count,1);
});
test("temporary errors and malformed responses preserve the old file",async t=>{
  const {store}=await fixture(t);
  for(const response of [ok({},503),ok({access_token:""}),ok({access_token:"new",expires_in:-1})]){
    await assert.rejects(tokenProvider(env,store,async()=>response));
    assert.deepEqual(await store.read(),old);
  }
});
test("legacy token, re-login after rejection, and mismatched client",async t=>{
  const {file,store}=await fixture(t);
  const get=tokenProvider(env,store,async()=>assert.fail());
  await writeFile(file,"legacy");
  assert.equal(await get(),"legacy");
  await assert.rejects(get("legacy"),/login required/);
  await store.write({...old,client:"different"});
  await assert.rejects(get(),/login required/);
});
test("stdio process speaks newline-delimited MCP without credentials",()=>{
  const result=spawnSync(process.execPath,["src/stdio.mjs"],{
    input:JSON.stringify({...call,method:"tools/list"})+"\n",encoding:"utf8",env:{},timeout:5000
  });
  assert.ifError(result.error);
  assert.equal(result.status,0);
  assert.equal(JSON.parse(result.stdout).result.tools.length,tools.length);
});

test("token endpoint receives an explicitly encoded form and optional null fields",async()=>{
  const t=await exchange(env,{code:"a+b&c",grant_type:"authorization_code"},async(url,opt)=>{
    assert.equal(opt.headers.Accept,"application/json");
    assert.match(opt.headers["Content-Type"],/^application\/x-www-form-urlencoded/);
    assert.equal(typeof opt.body,"string");
    assert.equal(new URLSearchParams(opt.body).get("code"),"a+b&c");
    assert.equal(opt.redirect,"manual");
    return ok({access_token:"a",refresh_token:null,expires_in:null});
  });
  assert.equal(t.access,"a");
  assert.equal(t.refresh,null);
});

test("legacy Workers: do not follow a token redirect or accept its JSON",async()=>{
  let calls=0;
  await assert.rejects(exchange(env,{grant_type:"authorization_code",code:"example"},async(url,init)=>{
    calls++;
    assert.equal(init.redirect,"manual");
    return Response.json({access_token:"unexpected"},{status:307,headers:{Location:"https://example.org/"}});
  }),err=>err.reason==="redirect"&&err.status===307);
  assert.equal(calls,1);
});
test("legacy Workers: API key and bearer requests reject redirect responses",async()=>{
  for(const [name,args] of [["collection",{}],["steam_prices",{appIds:[620]}],["steam_library",{}]]){
    let calls=0;
    const res=await rpc({...call,params:{name,arguments:args}},{
      ITAD_ACCESS_TOKEN:"test",ITAD_API_KEY:"test",STEAM_ID64:"76561190000000000",STEAM_API_KEY:"test"
    },async(url,init)=>{
      calls++;
      assert.equal(init.redirect,"manual");
      return Response.redirect("https://example.org/",302);
    });
    assert.equal(calls,1);
    assert.equal(res.result.isError,true);
  }
});
