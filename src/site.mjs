import {setupView,fields} from "./setup-view.mjs";
import {dealCache} from "./deal-cache.mjs";
import {boundedText} from "./body.mjs";
import {run} from "./core.mjs";
import {itadClient} from "./itad.mjs";
import {steam} from "./steam.mjs";
import {exchange,tokenProvider,ExchangeError} from "./oauth.mjs";
import {vault} from "./vault.mjs";
import {beforeIdentityChange,managedHistory} from "./snapshot-worker.mjs";
const random=()=>crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
const headers={"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer",
 "Content-Security-Policy":"default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' https://isthereanydeal.com",
 "X-Content-Type-Options":"nosniff"};
const redirect=url=>new Response(null,{status:303,headers:{...headers,Location:url}});
export async function site(req,env,mcp){
  const url=new URL(req.url),path=url.pathname,origin=env.PUBLIC_ORIGIN;
  const {t,back,page,setup}=path==="/mcp"?{}:setupView(req,url,headers);
  const redirect_uri=origin+"/itad/callback";
  // Only reachable after the Worker's Access verification.
  const setupRequest=req.method==="GET"&&(path==="/"||path==="/setup");
  const problem=message=>page("<section><h2>"+t.deploymentFailed+"</h2>"+message+"</section>"+back,503);
  let store,config;
  try{store=await vault(env);}catch(e){
    if(!setupRequest)throw e;
    return problem(t.missingKey);
  }
  try{config=(await store.get("config"))||{};}catch(e){
    if(!setupRequest)throw e;
    return problem(t.settingsError);
  }
  if(path==="/mcp"){
    const getAccess=tokenProvider(config,store);
    return mcp(req,{...config,getAccess,dealCache:dealCache(store,config.cacheRevision)},managedHistory(env,store,config));
  }
  if(setupRequest){
    let token;
    try{token=await store.read();}catch{
      return problem(t.tokenError);
    }
    return setup(config,!!token?.access,origin,random());
  }
  if(req.method==="GET"&&path==="/itad/callback"){
    const state=url.searchParams.get("state"),code=url.searchParams.get("code");
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs="));
    if(url.searchParams.has("error"))return page(t.declined+back,400);
    if(!state||!code||cookie!=="__Host-gs="+state||!/^[a-f0-9]{64}$/.test(state))return page(t.expired+back,400);
    let phase="state";
    try{
      const entry=await store.take("state:"+state);
      if(!entry||entry.client!==config.ITAD_CLIENT_ID)return page(t.used+back,400);
      phase="lock";
      await store.lock(async()=>{
        const saved=(await store.get("config"))||{};
        if(saved.ITAD_CLIENT_ID!==config.ITAD_CLIENT_ID||saved.ITAD_CLIENT_SECRET!==config.ITAD_CLIENT_SECRET)
          throw Error("Configuration changed");
        phase="exchange";
        const token=await exchange(config,{grant_type:"authorization_code",code,redirect_uri,code_verifier:entry.verifier});
        phase="save";
        // A fresh grant can name a different user of the same ITAD app.
        const next=await beforeIdentityChange(env,store,saved);
        await store.write(token);
        if(next!==saved)await store.put("config",next);
        phase="unlock";
      });
    }catch(e){
      const tips={
        invalid_grant:t.invalidGrant,
        invalid_client:t.invalidClient,
        invalid_scope:t.invalidScope,
        redirect:t.redirect,
        transport:t.transport,
        http:t.http,
        state:t.state,lock:t.lock,
        save:t.saveToken,unlock:t.unlock
      };
      const code=e instanceof ExchangeError?e.reason:phase;
      const status=e instanceof ExchangeError&&e.status?"HTTP "+e.status+" · ":"";
      const message=tips[code]||(e instanceof ExchangeError&&e.status?t.rejected:t.parse);
      return page("<section>"+message+"<br><small>"+status+"ITAD-"+code+"</small></section>"+back,502);
    }
    const r=redirect("/setup");
    r.headers.set("Set-Cookie","__Host-gs=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax");
    return r;
  }
  if(req.method!=="POST")return page(t.submit+back,405);
  const from=req.headers.get("Origin");
  const context=req.headers.get("Sec-Fetch-Site");
  if((context&&context!=="same-origin")||(from&&from!=="null"&&from!==origin))
    return page(t.origin+back,403);
  const raw=await boundedText(req);
  if(raw===null)return page(t.tooLarge+back,413);
  const form=req.headers.get("Content-Type")?.split(";")[0]==="application/x-www-form-urlencoded"?
    new URLSearchParams(raw):null;
  if(from!==origin){
    // Privacy browsers may suppress Origin. Require an exact, host-only nonce.
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs-form="));
    const value=form?.get("csrf");
    if(typeof value!=="string"||!/^[a-f0-9]{64}$/.test(value)||cookie!=="__Host-gs-form="+value)
      return page(t.formExpired+back,403);
  }
  if(path==="/check"){
    const local={...config,getAccess:tokenProvider(config,store)};
    const api=itadClient(local);
    const oauth=["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET"];
    // A connection check needs only the list endpoint, no pricing or recent playtime.
    const checks=[
      [t.library,["STEAM_ID64","STEAM_API_KEY"],()=>steam("library",local,fetch,{idsOnly:true})],
      [t.wishlist,["STEAM_ID64"],()=>steam("wishlist",local,fetch,{idsOnly:true})],
      [t.prices,["ITAD_API_KEY"],async()=>(await run("steam_prices",{appIds:[620]},local)).results[0]?.prices?.deals??[]],
      [t.giveaways,["ITAD_API_KEY"],async()=>(await run("giveaways",{limit:1},local)).results],
      [t.collection,oauth,()=>api("/collection/games/v1")],
      [t.waitlist,oauth,()=>api("/waitlist/games/v1")]
    ];
    const rows=await Promise.all(checks.map(async([label,keys,load])=>{
      let status=t.missing;
      if(keys.every(k=>config[k])){
        try {
          const samples=await load();
          status=!Array.isArray(samples)?t.checkFailed:samples.length?t.success:label===t.prices?t.noOffers:t.noSample;
        }catch(e){
          status=e.message.includes("npm run login")?t.reconnect:
            keys.includes("STEAM_ID64")?t.visibility:t.checkFailed;
        }
      }
      return "<section>"+label+"<br>"+status+"</section>";
    }));
    return page(rows.join("")+back);
  }
  if(path==="/save"){
    if(!form)return page(t.invalidForm+back,415);
    for(const key of fields){
      const value=form.get(key)?.trim();
      if(value&&(value.length>1024||/\s/.test(value)||(key==="STEAM_ID64"&&!/^7656119\d{10}$/.test(value))))
        return page(key+t.invalidValue+back,400);
    }
    await store.lock(async()=>{
      const saved=(await store.get("config"))||{};
      let next={...saved};
      let reset=false;
      for(const field of fields){
        const value=String(form.get(field)||"").trim();
        if(!value)continue;
        if(field.startsWith("ITAD_CLIENT")&&next[field]!==value)reset=true;
        next[field]=value;
      }
      if(reset||next.STEAM_ID64!==saved.STEAM_ID64||saved.historyNext)
        next=await beforeIdentityChange(env,store,saved,next);
      if(reset)await store.remove("token");
      next.cacheRevision=crypto.randomUUID();
      await store.put("config",next);
    });
    return redirect("/setup");
  }
  if(path==="/itad/start"){
    if(!config.ITAD_CLIENT_ID||!config.ITAD_CLIENT_SECRET)return page(t.needClient+back,400);
    const state=random(),verifier=random();
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier));
    const challenge=btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
    await env.DB.prepare("DELETE FROM vault WHERE name LIKE 'state:%' AND expires<=?").bind(Date.now()).run();
    await store.put("state:"+state,{verifier,client:config.ITAD_CLIENT_ID},Date.now()+600000);
    const params=new URLSearchParams({response_type:"code",client_id:config.ITAD_CLIENT_ID,redirect_uri,
      scope:"wait_read coll_read",state,code_challenge:challenge,code_challenge_method:"S256"});
    const response=redirect("https://isthereanydeal.com/oauth/authorize/?"+params);
    response.headers.set("Set-Cookie","__Host-gs="+state+"; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax");
    return response;
  }
  return page(t.notFound,404);
}
