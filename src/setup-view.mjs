import {version} from "./version.mjs";
import {translate} from "./i18n.mjs";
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
  const t=translate(en?"en":"zh");
  const lang=t.locale;
  const back=`<p><a href="/setup">${t.back}</a></p>`;
  const page=(html,status=200)=>new Response(`<!doctype html><html lang="${lang}"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>GameShelf MCP · ${t.title}</title><style>${style}</style></head>
    <body><header><small>GAMESHELF / ${version}</small><nav aria-label="${t.language}">
    <a lang="zh-CN" href="/setup?lang=zh"${en?"":' aria-current="page"'}>中文</a>
    <a lang="en" href="/setup?lang=en"${en?' aria-current="page"':""}>English</a></nav></header>
    <main><h1>${t.heading}</h1>${html}</main></body></html>`,
    {status,headers:{...headers,"Content-Language":lang}});

  function setup(config,connected,origin,nonce){
    const remaining=fields.filter(k=>!config[k]).length;
    const next=remaining?
      t.remaining(remaining):
      !connected?t.connectNext:
      t.checkNext;
    const labels=t.labels;
    const hidden=`<input type="hidden" name="csrf" value="${nonce}">`;
    const inputs=fields.map((k,i)=>{
      const group=i===0?"<h2>1 · Steam</h2>":i===2?"<h2>2 · IsThereAnyDeal</h2>":"";
      const input=i===0?'type="text" inputmode="numeric" pattern="7656119[0-9]{10}"':'type="password"';
      return `${group}<label>${labels[i]}<br><small>${k}${config[k]?t.saved:""}</small>
      <input maxlength="1024" autocomplete="off" autocapitalize="none" spellcheck="false" ${input} name="${k}"></label>`;
    }).join("");
    const response=page(`<section><h2>${t.ready}</h2>
      <small>${t.readyDetail}</small>
      <p>${next}</p><a href="#next">${t.goNext}</a></section>
      <p>${t.progress} ${fields.length-remaining}/${fields.length}</p>
      <section><h2>${t.connections}</h2>ITAD · ${connected?t.connected:t.disconnected}
      <p>${t.callback}</p><code>${origin}/itad/callback</code></section>
      <details><summary>${t.help}</summary>
      <p>${t.helpBody}</p></details>
      <section ${remaining?'id="next"':""}><form method="post" action="/save" autocomplete="off">${hidden}${inputs}
      <p>${t.keepValues}</p>
      <button>${t.save}</button></form></section>
      <h2 ${!remaining?'id="next"':""}>3 · ${t.authorize}</h2>
      <form method="post" action="/itad/start">${hidden}<button>${t.connect}</button></form>
      <form method="post" action="/check">${hidden}<button class="secondary">${t.check}</button></form>
      <small>${t.checkHint}</small>
      <p>${t.endpoint}</p><code>${origin}/mcp</code>`);
    response.headers.set("Referrer-Policy","same-origin");
    response.headers.append("Set-Cookie","__Host-gs-form="+nonce+"; Path=/; Secure; HttpOnly; SameSite=Strict");
    if(explicit)response.headers.append("Set-Cookie","__Host-gs-lang="+selected+"; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax");
    return response;
  }
  return {page,setup,t,back};
}
