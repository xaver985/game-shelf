// Explicit manual integration check. Do not print personal data or provider errors.
import {run} from "./src/core.mjs";
import {tokenProvider} from "./src/oauth.mjs";
import {localStore} from "./src/local-store.mjs";
const env={STEAM_ID64:process.env.STEAM_ID64,STEAM_API_KEY:process.env.STEAM_API_KEY,ITAD_API_KEY:process.env.ITAD_API_KEY,ITAD_ACCESS_TOKEN:process.env.ITAD_ACCESS_TOKEN};
if(!env.ITAD_ACCESS_TOKEN)env.getAccess=tokenProvider(process.env,localStore());
async function check(name,args,validate){
  try {
    if(!validate(await run(name,args,env)))throw Error();
    console.log(name,"OK");
  } catch(e){
    console.error(name,"FAILED",/^ITAD HTTP \d{3}$/.test(e.message)?e.message:"Check credentials, login, network and response format.");
    process.exitCode=1;
  }
}
await check("steam_prices",{appIds:[620],country:"CN"},r=>!!r.results[0].prices?.deals?.length);
if(process.argv.includes("--personal")){
  await check("collection",{limit:1},r=>Array.isArray(r.games));
  await check("waitlist_deals",{limit:1},r=>Array.isArray(r.results));
}

if(process.argv.includes("--steam")){
  await check("steam_library",{limit:1},r=>Array.isArray(r.games));
  await check("steam_wishlist",{limit:1},r=>Array.isArray(r.games));
  if(process.argv.includes("--personal"))
    await check("check_ownership",{appIds:[620]},r=>r.results.length===1);
}
