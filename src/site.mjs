import {dealCache} from "./deal-cache.mjs";
import {boundedText} from "./body.mjs";
import {run} from "./core.mjs";
import {exchange,tokenProvider,ExchangeError} from "./oauth.mjs";
import {vault} from "./vault.mjs";
const random=()=>crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
const headers={"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer",
 "Content-Security-Policy":"default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' https://isthereanydeal.com",
 "X-Content-Type-Options":"nosniff"};
const page=(html,status=200)=>new Response(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GameShelf MCP</title>
<style>body{background:#10191e;color:#edf5f8;font:16px/1.6 system-ui;margin:4vh auto;padding:20px;max-width:500px}input,button{display:block;box-sizing:border-box;width:100%;padding:12px;border:1px solid #50717a;border-radius:8px;margin:4px 0 14px;font:inherit}button{background:#95e8c9;color:#132823;font-weight:600}a{color:#95e8c9}section{padding:16px;background:#1b2b33;border-radius:12px;margin:16px 0}small{color:#bcd5de}body{margin:0 auto;padding:24px 16px 48px;overflow-wrap:anywhere;color-scheme:dark}h1{margin:6px 0 14px;font-size:1.8rem}h2{font-size:1.1rem;margin:0 0 10px;color:#95e8c9}label{display:block;margin-top:12px}code{display:block;padding:10px;background:#10191e;border-radius:6px;user-select:all;font-size:.9rem}input{background:#10191e;color:inherit}input:focus,button:focus,a:focus{outline:3px solid #f4cb76;outline-offset:2px}button{min-height:48px;cursor:pointer}details{margin:10px 0}summary{padding:8px 0;cursor:pointer}section{border:1px solid #2e444e}small{font-size:.875rem}</style>
<small>GAMESHELF / 1.1.1</small><h1>个人游戏库</h1>${html}</html>`,{status,headers});
const back='<p><a href="/setup">返回配置页</a></p>';
const redirect=url=>new Response(null,{status:303,headers:{...headers,Location:url}});
const fields=["STEAM_ID64","STEAM_API_KEY","ITAD_API_KEY","ITAD_CLIENT_ID","ITAD_CLIENT_SECRET"];
export async function site(req,env,mcp){
  const url=new URL(req.url),path=url.pathname,origin=env.PUBLIC_ORIGIN;
  const redirect_uri=origin+"/itad/callback";
  // Only reachable after the Worker's Access verification.
  const setupRequest=req.method==="GET"&&(path==="/"||path==="/setup");
  const problem=message=>page("<section><h2>部署检查未通过</h2>"+message+"</section>"+back,503);
  let store,config;
  try{store=await vault(env);}catch(e){
    if(!setupRequest)throw e;
    return problem("请在 Worker 的 Secrets 中设置 VAULT_KEY。新部署可使用密码管理器生成的 64 位随机字母数字串。已有数据库请恢复原密钥。");
  }
  try{config=(await store.get("config"))||{};}catch(e){
    if(!setupRequest)throw e;
    return problem("无法读取配置。请检查 D1 的 DB 绑定、vault 表和原 VAULT_KEY。已有数据时请勿重新生成密钥。");
  }
  if(path==="/mcp"){
    const getAccess=tokenProvider(config,store);
    return mcp(req,{...config,getAccess,dealCache:dealCache(store,config.cacheRevision)});
  }
  if(setupRequest){
    let token;
    try{token=await store.read();}catch{
      return problem("无法读取 ITAD 授权记录，请检查原密钥和数据库绑定。");
    }
    const remaining=fields.filter(k=>!config[k]).length;
    const next=remaining?"还需填写 "+remaining+" 项。请先复制下方的 ITAD 回调地址，注册应用后保存配置。":
      !token?.access?"配置已保存，请连接 ITAD 收藏与愿望单。":"请检查 Steam 与 ITAD 连接，然后将页面底部的地址添加到 MCP 客户端。";
    const nonce=random();
    const hidden=`<input type="hidden" name="csrf" value="${nonce}">`;
    const setup=page(`<section><h2>部署检查通过</h2><small>Access 已验证 · D1 可读取 · 已加载加密密钥</small><p>${next}</p><a href="#next">前往下一步</a></section><p>单用户 · 只读 · 已填写 ${fields.filter(k=>config[k]).length}/5 项</p>
    <section><h2>连接状态</h2>ITAD 授权 · ${token?.access?"已保存，调用时验证":"未连接"}<br>ITAD 应用回调地址<br><code style="overflow-wrap:anywhere">${redirect_uri}</code></section>
    <details><summary>如何获取密钥和设置回调？</summary><p>在 <a href="https://isthereanydeal.com/apps/">ITAD 后台</a> 为此服务单独注册应用。保留旧服务的回调地址。<a href="https://steamcommunity.com/dev/apikey">Steam API Key</a> 用于读取个人游戏库。Steam 愿望单需要公开。</p></details>
    <section ${remaining?'id="next"':""}><form method="post" action="/save" autocomplete="off">${hidden}
    ${fields.map((k,i)=>(i===0?'<h2>1 · Steam</h2>':i===2?'<h2>2 · IsThereAnyDeal</h2>':'')+'<label>'+['Steam ID（17 位数字）','Steam API 密钥','ITAD API 密钥','OAuth 客户端 ID','OAuth 客户端密钥'][i]+'<br><small>'+k+'</small>'+(config[k]?' · 已设置':'')+'<input maxlength="1024" autocomplete="off" autocapitalize="none" spellcheck="false" type="'+(k==="STEAM_ID64"?'text" inputmode="numeric" pattern="7656119[0-9]{10}':"password")+'" name="'+k+'"></label>').join("")}
    <p>留空保留原值。修改 ITAD 客户端配置后请重新授权。</p>
    <button>保存配置</button></form></section>
    <h2 ${!remaining?'id="next"':""}>3 · 授权与检查</h2><form method="post" action="/itad/start">${hidden}<button>连接 ITAD 收藏与愿望单</button></form>
    <form method="post" action="/check">${hidden}<button>检查 Steam 与 ITAD 连接</button></form>
    <small>检查会读取账号数据并查询一款游戏的价格。页面只显示状态，不展示游戏列表或凭据。</small>
    <p>ChatGPT MCP 地址</p><code>${origin}/mcp</code>`);
    // no-referrer makes normal form POSTs carry Origin: null in browsers.
    setup.headers.set("Referrer-Policy","same-origin");
    setup.headers.set("Set-Cookie","__Host-gs-form="+nonce+"; Path=/; Secure; HttpOnly; SameSite=Strict");
    return setup;
  }
  if(req.method==="GET"&&path==="/itad/callback"){
    const state=url.searchParams.get("state"),code=url.searchParams.get("code");
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs="));
    if(url.searchParams.has("error"))return page("ITAD 未授予访问权限，请从配置页重新连接。"+back,400);
    if(!state||!code||cookie!=="__Host-gs="+state||!/^[a-f0-9]{64}$/.test(state))return page("授权未完成或已过期。"+back,400);
    let phase="state";
    try{
      const entry=await store.take("state:"+state);
      if(!entry||entry.client!==config.ITAD_CLIENT_ID)return page("链接已用过或已过期，请从配置页重新连接。"+back,400);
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
        invalid_grant:"授权码已失效或校验失败，请从配置页重新连接。不要刷新回调页。",
        invalid_client:"ITAD 拒绝了客户端身份。请核对 Client ID 和 Client Secret 是否来自同一应用。",
        invalid_scope:"ITAD 未批准所请求的读取权限。",
        redirect:"ITAD 令牌接口发生重定向，已停止请求以保护凭据。",
        transport:"连接 ITAD 令牌接口失败，请稍后从配置页重试。",
        http:"ITAD 令牌接口返回异常状态。",
        state:"无法读取临时授权记录。",lock:"授权存储正忙，请稍后重试。",
        save:"已收到授权，但写入加密存储失败。",unlock:"授权已保存，请返回配置页检查连接。"
      };
      const code=e instanceof ExchangeError?e.reason:phase;
      const status=e instanceof ExchangeError&&e.status?"HTTP "+e.status+" · ":"";
      const message=tips[code]||(e instanceof ExchangeError&&e.status?"ITAD 拒绝了授权请求。":"无法解析 ITAD 授权响应。");
      return page("<section>"+message+"<br><small>"+status+"ITAD-"+code+"</small></section>"+back,502);
    }
    const r=redirect("/setup");
    r.headers.set("Set-Cookie","__Host-gs=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax");
    return r;
  }
  if(req.method!=="POST")return page("请从配置页提交表单。"+back,405);
  const from=req.headers.get("Origin");
  const context=req.headers.get("Sec-Fetch-Site");
  if((context&&context!=="same-origin")||(from&&from!=="null"&&from!==origin))
    return page("提交来源与本站不符，请重新打开配置页。"+back,403);
  const raw=await boundedText(req);
  if(raw===null)return page("表单过大。"+back,413);
  const form=req.headers.get("Content-Type")?.split(";")[0]==="application/x-www-form-urlencoded"?
    new URLSearchParams(raw):null;
  if(from!==origin){
    // Privacy browsers may suppress Origin. Require an exact, host-only nonce.
    const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("__Host-gs-form="));
    const value=form?.get("csrf");
    if(typeof value!=="string"||!/^[a-f0-9]{64}$/.test(value)||cookie!=="__Host-gs-form="+value)
      return page("表单已过期，请重新打开配置页后提交。"+back,403);
  }
  if(path==="/check"){
    const local={...config,getAccess:tokenProvider(config,store)};
    const checks=[
      ["Steam 游戏库","steam_library",["STEAM_ID64","STEAM_API_KEY"]],
      ["Steam 公开愿望单","steam_wishlist",["STEAM_ID64"]],
      ["ITAD 国区价格","steam_prices",["ITAD_API_KEY"]],
      ["ITAD 收藏","collection",["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET"]],
      ["ITAD 愿望单","waitlist_deals",["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET","ITAD_API_KEY"]]
    ];
    const rows=[];
    for(const [label,name,keys] of checks){
      let status="尚未配置";
      if(keys.every(k=>config[k])){
        try {
          const output=await run(name,name==="steam_prices"?{appIds:[620]}:{limit:1},local);
          status=name==="steam_prices"&&!output.results[0]?.prices?.deals?.length?"已连接，未返回报价":"已连接";
        }catch(e){
          status=e.message.includes("npm run login")?"请重新连接 ITAD":
            name.startsWith("steam_")&&name!=="steam_prices"?"请核对账号、密钥及可见性":"请核对密钥与授权，或稍后重试";
        }
      }
      rows.push("<section>"+label+"<br>"+status+"</section>");
    }
    return page(rows.join("")+back);
  }
  if(path==="/save"){
    if(!form)return page("表单格式不正确。"+back,415);
    for(const key of fields){
      const value=form.get(key)?.trim();
      if(value&&(value.length>1024||/\s/.test(value)||(key==="STEAM_ID64"&&!/^7656119\d{10}$/.test(value))))
        return page(key+" 格式不正确，请检查后再保存。"+back,400);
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
    if(!config.ITAD_CLIENT_ID||!config.ITAD_CLIENT_SECRET)return page("请先保存 ITAD 客户端 ID 和密钥。"+back,400);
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
  return page("页面不存在。",404);
}
