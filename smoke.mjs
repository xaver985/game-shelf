// Explicit manual integration check. Do not print personal data or provider errors.
import {run,providerRoute} from "./src/core.mjs";
import {tokenProvider} from "./src/oauth.mjs";
import {dealCache} from "./src/deal-cache.mjs";
import {localStore} from "./src/local-store.mjs";
const env={STEAM_ID64:process.env.STEAM_ID64,STEAM_API_KEY:process.env.STEAM_API_KEY,ITAD_API_KEY:process.env.ITAD_API_KEY,ITAD_ACCESS_TOKEN:process.env.ITAD_ACCESS_TOKEN};
const showMetrics=process.argv.includes("--metrics");
if(showMetrics)env.dealCache=dealCache();
if(!env.ITAD_ACCESS_TOKEN)env.getAccess=tokenProvider(process.env,localStore());
// An empty live page can establish connectivity, but cannot exercise a filter.
function sample(rows,validate=()=>true){
  if(!Array.isArray(rows))return false;
  return rows.length?rows.every(validate):null;
}
async function check(name,args,validate){
  const metrics=showMetrics?{}:undefined;
  try {
    const valid=validate(await run(name,args,env,fetch,metrics));
    if(valid===null){console.log(name,"NO SAMPLE");return;}
    if(!valid){
      console.error(name,"FAILED: unexpected or incomplete result");
      process.exitCode=1;
      return;
    }
    console.log(name,"OK");
  } catch(e){
    console.error(name,"FAILED",providerRoute(e)??"",/^ITAD HTTP \d{3}$/.test(e.message)?e.message:"Check credentials, login, network and response format.");
    process.exitCode=1;
  } finally {
    if(metrics)console.log(name,"metrics",JSON.stringify(metrics));
  }
}
await check("steam_prices",{appIds:[620],country:"CN"},r=>!!r.results[0].prices?.deals?.length);
const research=process.argv.includes("--research");
if(research){
  await check("giveaways",{limit:5},r=>!r.invalidCount&&sample(r.results,g=>g.url.startsWith("https://")));
  await check("game_details",{appId:620},r=>!r.subscriptionsIncomplete&&!r.storeLowsIncomplete&&r.storeLows?.length>0&&sample(r.subscriptions));
  await check("steam_prices",{appIds:[620],shops:["Steam"],includeStoreLows:true},
    r=>r.results[0].storeLows?.some(d=>d.shop.name==="Steam")&&sample(r.results[0].prices?.deals,d=>d.shop.name==="Steam"));
  await check("search_games",{query:"Portal 2"},r=>r.storesAvailable&&r.results.some(g=>g.appIds.includes(620)));
  await check("search_games",{query:"星露谷物语",includeStores:false},r=>r.results.some(g=>g.appIds.includes(413150)));
  await check("price_history",{appId:620,days:180,country:"CN",shopId:61},
    r=>r.currencies.some(g=>g.currency==="CNY"&&g.observations>0&&g.monthly.length>0));
}
if(process.argv.includes("--personal")){
  await check("collection",{limit:1},r=>sample(r.games));
  await check("waitlist_deals",research?{limit:1,gamesOnly:true}:{limit:1},r=>sample(r.results));
}

if(process.argv.includes("--steam")){
  await check("steam_library",{limit:1},r=>sample(r.games));
  await check("steam_wishlist",{limit:1},r=>sample(r.games));
  if(research)await check("library_stats",{limit:1},r=>Array.isArray(r.backlog)&&Number.isInteger(r.recentMinutes));
  if(process.argv.includes("--personal")){
    await check("check_ownership",{appIds:[620]},r=>r.results.length===1&&Number.isInteger(r.results[0].unredeemedCopies));
    if(research){
      await check("check_ownership",{query:"星露谷物语"},r=>r.results.some(g=>g.appIds.includes(413150)));
      await check("budget_picks",{budget:80,currency:"CNY",maxGames:2,strategy:"discount"},r=>!r.restartRequired&&r.total<=80&&r.games.length<=2&&r.strategy==="discount"&&sample(r.games));
      await check("wishlist_deals",{drm:["Steam"],expiresWithinHours:72,limit:2},
        r=>!r.restartRequired&&sample(r.games,g=>g.offers.length>0&&g.offers.every(d=>d.drm.includes("Steam")&&d.expiry)));
    }
  }
}
