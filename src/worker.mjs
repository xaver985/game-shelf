import {boundedText} from "./body.mjs";
import {accessFailure} from "./access.mjs";
import {scheduledHistory} from "./snapshot-worker.mjs";
import {site} from "./site.mjs";
import { rpc } from "./core.mjs";

export default {
  // Returning this promise keeps the scheduled invocation alive. No HTTP
  // route can dispatch events. The default mode never opens a database.
  scheduled(controller,env){
    return scheduledHistory(controller,env);
  },
  async fetch(req, env, ctx) {
    if(env.ACCESS_TEAM_DOMAIN||env.VAULT_KEY||env.ACCESS_AUD||env.DB||env.PUBLIC_ORIGIN){
      const reason=await accessFailure(req,env,ctx);
      if(reason)return new Response("GameShelf: Access verification failed ("+reason+").",{
        status:401,headers:{"Cache-Control":"no-store","Content-Type":"text/plain; charset=utf-8"}
      });
      try {return await site(req,env,managedMcp);}
      catch{return new Response("GameShelf: internal error. Return to /setup.",{status:502,headers:{"Cache-Control":"no-store"}});}
    }
    return handle(req,env,false);
  }
};
// Post-Access transport. Pass only the managed read capability here.
export function managedMcp(req,config,reader){
  return handle(req,config,true,reader);
}
async function handle(req,env,managed,reader){
    const reply=(body,status)=>new Response(body,{status,headers:{
      "Content-Type":"application/json","Cache-Control":"no-store",
      ...(status===405?{Allow:"POST"}:{}),
      ...(status===401?{"WWW-Authenticate":"Bearer"}:{})
    }});
    if(new URL(req.url).pathname!=="/mcp")return reply(null,404);
    if(req.headers.has("Origin"))return reply(null,403);
    if(req.method!=="POST")return reply(null,405);
    if(!managed&&(!env.MCP_TOKEN || env.MCP_TOKEN.length<32))return reply(null,503);
    if(!managed&&req.headers.get("Authorization")!=="Bearer "+env.MCP_TOKEN)return reply(null,401);
    if(!/^application\/json(?:;|$)/i.test(req.headers.get("Content-Type")||""))return reply(null,415);
    if(Number(req.headers.get("Content-Length"))>32768)return reply(null,413);
    let q;
    try {
      const raw=await boundedText(req);
      if(raw===null)return reply(null,413);
      q=JSON.parse(raw);
    } catch {
      return reply(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Parse error"}}),400);
    }
    const result=await rpc(q,env,undefined,reader);
    if(managed&&result?.result?.isError&&result.result.content[0].text.includes("npm run login"))
      result.result.content[0].text="Authorize ITAD in /setup";
    return result?reply(JSON.stringify(result),200):reply(null,202);
}
