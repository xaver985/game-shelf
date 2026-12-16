// Run locally on the same device as your browser.
import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { exchange } from "./src/oauth.mjs";
import { localStore } from "./src/local-store.mjs";
const {ITAD_CLIENT_ID:client_id,ITAD_CLIENT_SECRET:client_secret}=process.env;
if(!client_id||!client_secret)throw Error("Configure ITAD_CLIENT_ID and ITAD_CLIENT_SECRET");
const redirect_uri="http://127.0.0.1:18736/callback";
const nonce=()=>randomBytes(40).toString("base64url");
const state=nonce(), code_verifier=nonce();
const params=new URLSearchParams({client_id,redirect_uri,state,response_type:"code",
 scope:"wait_read coll_read",code_challenge_method:"S256",
 code_challenge:createHash("sha256").update(code_verifier).digest("base64url")});
let busy=false;
if(process.env.ITAD_ACCESS_TOKEN)throw Error("Remove the static ITAD_ACCESS_TOKEN override before login");
const server=createServer(async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("Content-Type","text/plain; charset=utf-8");
  let u;
  try {u=new URL(req.url,redirect_uri);}catch{res.writeHead(400);res.end();return;}
  const code=u.searchParams.get("code");
  if(busy||req.method!=="GET"||req.headers.host!=="127.0.0.1:18736"||
     u.pathname!=="/callback"||u.searchParams.get("state")!==state||!code){
    res.writeHead(400);res.end("Invalid callback. Check authorization.");return;
  }
  busy=true;
  try{
    const token=await exchange(process.env,{grant_type:"authorization_code",code,code_verifier,redirect_uri});
    const store=localStore();
    await store.lock(()=>store.write(token));
    res.end("Connected. You can close this tab.");
    console.error("Saved local authorization. Do not upload .local-token to a Worker.");
  }catch{
    process.exitCode=1;res.writeHead(502);res.end("Authorization failed. Check credentials and redirect URI.");
  }finally{clearTimeout(timer);server.close();}
});
const timer=setTimeout(()=>{server.close();process.exitCode=1;console.error("Login timed out.");},300000);
server.listen(18736,"127.0.0.1",()=>console.error("Open on this device:\nhttps://isthereanydeal.com/oauth/authorize/?"+params));
