import {dealCache} from "./deal-cache.mjs";
import {tokenProvider} from "./oauth.mjs";
import {localStore} from "./local-store.mjs";
import { createInterface } from "node:readline";
import { rpc } from "./core.mjs";
const env={dealCache:dealCache(),STEAM_ID64:process.env.STEAM_ID64,STEAM_API_KEY:process.env.STEAM_API_KEY,ITAD_API_KEY:process.env.ITAD_API_KEY,ITAD_ACCESS_TOKEN:process.env.ITAD_ACCESS_TOKEN};
if(!env.ITAD_ACCESS_TOKEN) env.getAccess=tokenProvider(process.env,localStore());
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  if(!line.trim())continue;
  try{
    const response=await rpc(JSON.parse(line),env);
    if(response) console.log(JSON.stringify(response));
  }catch{
    console.log(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Parse error"}}));
  }
}
