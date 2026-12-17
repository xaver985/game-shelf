import {setupView,fields} from "./setup-view.mjs";
import {dealCache} from "./deal-cache.mjs";
import {boundedText} from "./body.mjs";
import {run} from "./core.mjs";
import {exchange,tokenProvider,ExchangeError} from "./oauth.mjs";
import {vault} from "./vault.mjs";
const random=()=>crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
const headers={"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer",
 "Content-Security-Policy":"default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' https://isthereanydeal.com",
 "X-Content-Type-Options":"nosniff"};
const redirect=url=>new Response(null,{status:303,headers:{...headers,Location:url}});
export async function site(req,env,mcp){
  const url=new URL(req.url),path=url.pathname,origin=env.PUBLIC_ORIGIN;
  const {t,back,page,setup}=setupView(req,url,headers);
  const redirect_uri=origin+"/itad/callback";
  // Only reachable after the Worker's Access verification.
  const setupRequest=req.method==="GET"&&(path==="/"||path==="/setup");
  const problem=message=>page("<section><h2>"+t("部署检查未通过","Deployment checks failed")+"</h2>"+message+"</section>"+back,503);
  let store,config;
  try{store=await vault(env);}catch(e){
    if(!setupRequest)throw e;
    return problem(t("请在 Worker 的 Secrets 中设置 VAULT_KEY。新部署可使用密码管理器生成的 64 位随机字母数字串。已有数据库请恢复原密钥。","Set VAULT_KEY in Worker Secrets. For a new install, generate 64 random letters and digits. For an existing database, restore the original key."));
  }
  try{config=(await store.get("config"))||{};}catch(e){
    if(!setupRequest)throw e;
    return problem(t("无法读取配置。请检查 D1 的 DB 绑定、vault 表和原 VAULT_KEY。已有数据时请勿重新生成密钥。","Cannot read settings. Check the D1 DB binding, vault table and original VAULT_KEY. Keep the existing key."));
  }
  if(path==="/mcp"){
    const getAccess=tokenProvider(config,store);
    return mcp(req,{...config,getAccess,dealCache:dealCache(store,config.cacheRevision)});
  }
  if(setupRequest){
    let token;
    try{token=await store.read();}catch{
      return problem(t("无法读取 ITAD 授权记录，请检查原密钥和数据库绑定。","Cannot read ITAD authorization. Check the original key and database binding."));
    }
    return setup(config,!!token?.access,origin,random());
  }
  if(req.method==="GET"&&path==="/itad/callback"){
    const state=url.searchParams.get("state"),code=url.searchParams.get("code");
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs="));
    if(url.searchParams.has("error"))return page(t("ITAD 未授予访问权限，请从配置页重新连接。","ITAD declined access. Reconnect from setup.")+back,400);
    if(!state||!code||cookie!=="__Host-gs="+state||!/^[a-f0-9]{64}$/.test(state))return page(t("授权未完成或已过期。","Authorization is incomplete or expired.")+back,400);
    let phase="state";
    try{
      const entry=await store.take("state:"+state);
      if(!entry||entry.client!==config.ITAD_CLIENT_ID)return page(t("链接已用过或已过期，请从配置页重新连接。","Link already used or expired. Reconnect from setup.")+back,400);
      phase="lock";
      await store.lock(async()=>{
        phase="exchange";
        const token=await exchange(config,{grant_type:"authorization_code",code,redirect_uri,code_verifier:entry.verifier});
        phase="save";
        await store.write(token);
        phase="unlock";
      });
    }catch(e){
      const tips={
        invalid_grant:t("授权码已失效或校验失败，请从配置页重新连接。不要刷新回调页。","Invalid or expired code. Reconnect from setup without reloading the callback."),
        invalid_client:t("ITAD 拒绝了客户端身份。请核对 Client ID 和 Client Secret 是否来自同一应用。","ITAD rejected the client. Check that both credentials belong to the same app."),
        invalid_scope:t("ITAD 未批准所请求的读取权限。","ITAD did not grant the requested read permissions."),
        redirect:t("ITAD 令牌接口发生重定向，已停止请求以保护凭据。","The ITAD token endpoint redirected. We stopped to protect your credentials."),
        transport:t("连接 ITAD 令牌接口失败，请稍后从配置页重试。","Cannot reach the ITAD token endpoint. Try again from setup."),
        http:t("ITAD 令牌接口返回异常状态。","Unexpected HTTP status from the ITAD token endpoint."),
        state:t("无法读取临时授权记录。","Cannot read temporary authorization."),lock:t("授权存储正忙，请稍后重试。","Authorization storage is busy. Try again shortly."),
        save:t("已收到授权，但写入加密存储失败。","Received authorization but could not save it in the encrypted vault."),unlock:t("授权已保存，请返回配置页检查连接。","Authorization saved. Check the connection from setup.")
      };
      const code=e instanceof ExchangeError?e.reason:phase;
      const status=e instanceof ExchangeError&&e.status?"HTTP "+e.status+" · ":"";
      const message=tips[code]||(e instanceof ExchangeError&&e.status?t("ITAD 拒绝了授权请求。","ITAD rejected the authorization request."):t("无法解析 ITAD 授权响应。","Cannot parse the authorization response."));
      return page("<section>"+message+"<br><small>"+status+"ITAD-"+code+"</small></section>"+back,502);
    }
    const r=redirect("/setup");
    r.headers.set("Set-Cookie","__Host-gs=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax");
    return r;
  }
  if(req.method!=="POST")return page(t("请从配置页提交表单。","Submit the form from setup.")+back,405);
  const from=req.headers.get("Origin");
  const context=req.headers.get("Sec-Fetch-Site");
  if((context&&context!=="same-origin")||(from&&from!=="null"&&from!==origin))
    return page(t("提交来源与本站不符，请重新打开配置页。","Invalid form origin. Reopen setup.")+back,403);
  const raw=await boundedText(req);
  if(raw===null)return page(t("表单过大。","Form too large.")+back,413);
  const form=req.headers.get("Content-Type")?.split(";")[0]==="application/x-www-form-urlencoded"?
    new URLSearchParams(raw):null;
  if(from!==origin){
    // Privacy browsers may suppress Origin. Require an exact, host-only nonce.
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs-form="));
    const value=form?.get("csrf");
    if(typeof value!=="string"||!/^[a-f0-9]{64}$/.test(value)||cookie!=="__Host-gs-form="+value)
      return page(t("表单已过期，请重新打开配置页后提交。","Form expired. Reopen setup and submit again.")+back,403);
  }
  if(path==="/check"){
    const local={...config,getAccess:tokenProvider(config,store)};
    const checks=[
      [t("Steam 游戏库","Steam library"),"steam_library",["STEAM_ID64","STEAM_API_KEY"]],
      [t("Steam 公开愿望单","Steam public wishlist"),"steam_wishlist",["STEAM_ID64"]],
      [t("ITAD 国区价格","ITAD prices in China"),"steam_prices",["ITAD_API_KEY"]],
      [t("ITAD 收藏","ITAD Collection"),"collection",["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET"]],
      [t("ITAD 愿望单","ITAD Waitlist"),"waitlist_deals",["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET","ITAD_API_KEY"]]
    ];
    const rows=[];
    for(const [label,name,keys] of checks){
      let status=t("尚未配置","Not configured");
      if(keys.every(k=>config[k])){
        try {
          const output=await run(name,name==="steam_prices"?{appIds:[620]}:{limit:1},local);
          status=name==="steam_prices"&&!output.results[0]?.prices?.deals?.length?t("已连接，未返回报价","Connected, no offers found"):t("已连接","Connected");
        }catch(e){
          status=e.message.includes("npm run login")?t("请重新连接 ITAD","Reconnect ITAD"):
            name.startsWith("steam_")&&name!=="steam_prices"?t("请核对账号、密钥及可见性","Check account, key and visibility"):t("请核对密钥与授权，或稍后重试","Check keys and authorization or try again later");
        }
      }
      rows.push("<section>"+label+"<br>"+status+"</section>");
    }
    return page(rows.join("")+back);
  }
  if(path==="/save"){
    if(!form)return page(t("表单格式不正确。","Invalid form format.")+back,415);
    for(const key of fields){
      const value=form.get(key)?.trim();
      if(value&&(value.length>1024||/\s/.test(value)||(key==="STEAM_ID64"&&!/^7656119\d{10}$/.test(value))))
        return page(key+t(" 格式不正确，请检查后再保存。"," is invalid. Check the value before saving.")+back,400);
    }
    await store.lock(async()=>{
      const next=(await store.get("config"))||{};
      let reset=false;
      for(const field of fields){
        const value=String(form.get(field)||"").trim();
        if(!value)continue;
        if(field.startsWith("ITAD_CLIENT")&&next[field]!==value)reset=true;
        next[field]=value;
      }
      if(reset)await store.remove("token");
      next.cacheRevision=crypto.randomUUID();
      await store.put("config",next);
    });
    return redirect("/setup");
  }
  if(path==="/itad/start"){
    if(!config.ITAD_CLIENT_ID||!config.ITAD_CLIENT_SECRET)return page(t("请先保存 ITAD 客户端 ID 和密钥。","Save the ITAD client ID and secret first.")+back,400);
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
  return page(t("页面不存在。","Page not found."),404);
}
