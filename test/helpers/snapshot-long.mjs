import {at,deal,id,sample} from "./snapshot-fixture.mjs";

// Fix only the synthetic elapsed time so cold readers can regenerate the
// expected bytes independently, without persisting a digest or the run.
export async function longSample(now=at){
  const range=n=>Array.from({length:n},(_,i)=>i+1);
  const run=await sample({now,wishes:range(930),waitlist:[{id:id(930)}],
    prices:keys=>keys.map(id=>{
      const n=Number(id.slice(-12));
      return {id,deals:range(n<=460?5:4).map(shop=>deal(shop,10+shop,{productId:"game-"+n,
        drm:[{id:2,name:"Steam"}],url:"https://store.invalid/games/"+n+"?context="+"A".repeat(300)})).reverse()};
    }).reverse()});
  run.diagnostics.performance.elapsedMs=0;
  return run;
}
