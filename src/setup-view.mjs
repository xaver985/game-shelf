export const fields=["STEAM_ID64","STEAM_API_KEY","ITAD_API_KEY","ITAD_CLIENT_ID","ITAD_CLIENT_SECRET"];

const style=`
  *{box-sizing:border-box}
  body{background:#10191e;color:#edf5f8;color-scheme:dark;font:16px/1.6 system-ui,sans-serif;
    max-width:560px;overflow-wrap:anywhere;margin:0 auto;padding:20px 16px 48px}
  header,nav{display:flex;align-items:center;justify-content:space-between;gap:6px}
  header small{letter-spacing:.08em;font-size:.75rem;font-weight:650}
  nav{border:1px solid #395461;border-radius:10px;padding:3px;gap:0}
  nav a{padding:6px 12px;border-radius:7px;font-size:.88rem;text-decoration:none}
  nav [aria-current]{background:#28453f;color:#b1f9e0;font-weight:650}
  h1{margin:12px 0 16px;font-size:1.8rem;line-height:1.2}
  h2{font-size:1.1rem;margin:0 0 10px;color:#95e8c9}
  section{padding:16px;background:#1b2b33;border:1px solid #2e444e;border-radius:12px;margin:16px 0}
  section p{margin:8px 0}
  input,button,code{display:block;width:100%;padding:12px;border:1px solid #50717a;border-radius:8px;margin:4px 0 14px;font:inherit}
  input,code{background:#10191e;color:inherit}
  code{font: .9rem/1.6 ui-monospace,monospace;user-select:all;border-color:#2e444e}
  input:focus,button:focus,a:focus-visible,summary:focus-visible{outline:3px solid #f4cb76;outline-offset:2px}
  button{min-height:48px;cursor:pointer;background:#95e8c9;color:#132823;font-weight:650}
  button:hover{background:#b1f9e0}
  button.secondary{background:transparent;color:#95e8c9;border-color:#95e8c9}
  a{color:#95e8c9}small{color:#bcd5de;font-size:.875rem}
  label{display:block;margin-top:12px}details{margin:10px 0}summary{padding:8px 0;cursor:pointer}
`;

export function setupView(req,url,headers){
  const selected=url.searchParams.get("lang");
  const preference=req.headers.get("Cookie")?.split(/;\s*/).find(s=>s.startsWith("__Host-gs-lang="));
  const explicit=selected==="en"||selected==="zh";
  const en=explicit?selected==="en":preference==="__Host-gs-lang=en";
  const t=(zh,english)=>en?english:zh;
  const lang=t("zh-CN","en");
  const back=`<p><a href="/setup">${t("返回配置页","Back to setup")}</a></p>`;
  const page=(html,status=200)=>new Response(`<!doctype html><html lang="${lang}"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>GameShelf MCP · ${t("个人游戏库","My library")}</title><style>${style}</style></head>
    <body><header><small>GAMESHELF / 1.2.0</small><nav aria-label="${t("选择语言","Language")}">
    <a lang="zh-CN" href="/setup?lang=zh"${en?"":' aria-current="page"'}>中文</a>
    <a lang="en" href="/setup?lang=en"${en?' aria-current="page"':""}>English</a></nav></header>
    <main><h1>${t("个人游戏库","My game library")}</h1>${html}</main></body></html>`,
    {status,headers:{...headers,"Content-Language":lang}});

  function setup(config,connected,origin,nonce){
    const remaining=fields.filter(k=>!config[k]).length;
    const next=remaining?
      t(`还需填写 ${remaining} 项。复制下方的 ITAD 回调地址，注册应用后保存配置。`,
        `Complete ${remaining} more ${remaining===1?"field":"fields"}. Copy the callback URL below, register your ITAD app and save your settings.`):
      !connected?t("配置已保存，请连接 ITAD 收藏与愿望单。","Settings saved. Connect your ITAD Collection and Waitlist."):
      t("请检查 Steam 与 ITAD 连接，再将页面底部的地址添加到 MCP 客户端。","Check both connections, then add the MCP URL below to your client.");
    const labels=t(["Steam ID（17 位数字）","Steam API 密钥","ITAD API 密钥","OAuth 客户端 ID","OAuth 客户端密钥"],
      ["Steam ID (17 digits)","Steam API key","ITAD API key","OAuth client ID","OAuth client secret"]);
    const hidden=`<input type="hidden" name="csrf" value="${nonce}">`;
    const inputs=fields.map((k,i)=>{
      const group=i===0?"<h2>1 · Steam</h2>":i===2?"<h2>2 · IsThereAnyDeal</h2>":"";
      const input=i===0?'type="text" inputmode="numeric" pattern="7656119[0-9]{10}"':'type="password"';
      return `${group}<label>${labels[i]}<br><small>${k}${config[k]?t(" · 已设置"," · Saved"):""}</small>
      <input maxlength="1024" autocomplete="off" autocapitalize="none" spellcheck="false" ${input} name="${k}"></label>`;
    }).join("");
    const response=page(`<section><h2>${t("部署检查通过","Deployment checks passed")}</h2>
      <small>${t("Access 已验证 · D1 可读取 · 已加载加密密钥","Access verified · D1 readable · Encryption key loaded")}</small>
      <p>${next}</p><a href="#next">${t("前往下一步","Go to next step")}</a></section>
      <p>${t("单用户 · 只读 · 已填写","Single user · Read-only · Fields saved")} ${fields.length-remaining}/5</p>
      <section><h2>${t("连接状态","Connections")}</h2>ITAD · ${connected?t("已保存，调用时验证","Saved, verified on use"):t("未连接","Not connected")}
      <p>${t("ITAD 应用回调地址","ITAD callback URL")}</p><code>${origin}/itad/callback</code></section>
      <details><summary>${t("如何获取密钥和设置回调？","Where do I get the keys?")}</summary>
      <p>${t('在 <a href="https://isthereanydeal.com/apps/">ITAD 后台</a> 注册专用应用，保留旧服务的回调地址。使用 <a href="https://steamcommunity.com/dev/apikey">Steam API 密钥</a> 读取游戏库，Steam 愿望单需公开。',
        'Register a dedicated <a href="https://isthereanydeal.com/apps/">ITAD app</a> and keep any existing callback URLs. Use a <a href="https://steamcommunity.com/dev/apikey">Steam API key</a> for your library. Set your Steam wishlist to public.')}</p></details>
      <section ${remaining?'id="next"':""}><form method="post" action="/save" autocomplete="off">${hidden}${inputs}
      <p>${t("留空保留原值。修改 ITAD 客户端配置后请重新授权。","Leave fields blank to keep saved values. Reconnect ITAD after changing its client credentials.")}</p>
      <button>${t("保存配置","Save settings")}</button></form></section>
      <h2 ${!remaining?'id="next"':""}>3 · ${t("授权与检查","Authorization and checks")}</h2>
      <form method="post" action="/itad/start">${hidden}<button>${t("连接 ITAD 收藏与愿望单","Connect ITAD Collection and Waitlist")}</button></form>
      <form method="post" action="/check">${hidden}<button class="secondary">${t("检查 Steam 与 ITAD 连接","Check Steam and ITAD connections")}</button></form>
      <small>${t("检查会读取账号数据并查询一款游戏的价格。页面只显示状态，不展示游戏列表或凭据。",
        "This reads account data and checks one game price. Only connection status is displayed. Your games and credentials stay hidden.")}</small>
      <p>${t("ChatGPT MCP 地址","ChatGPT MCP URL")}</p><code>${origin}/mcp</code>`);
    response.headers.set("Referrer-Policy","same-origin");
    response.headers.append("Set-Cookie","__Host-gs-form="+nonce+"; Path=/; Secure; HttpOnly; SameSite=Strict");
    if(explicit)response.headers.append("Set-Cookie","__Host-gs-lang="+selected+"; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax");
    return response;
  }
  return {page,setup,t,back};
}
