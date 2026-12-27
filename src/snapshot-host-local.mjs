// Trusted local composition only. The host supplies an existing active
// profile and offline adapters. No account or options come from an RPC.
import {snapshotCron} from "./snapshot-schedule-local.mjs";

export async function openLocalHistory(app,profile,options={}){
  if(!options||typeof options!=="object"||Array.isArray(options)||
    Object.keys(options).some(k=>!["historyTools","scheduleEnabled","cron"].includes(k))||
    [options.historyTools,options.scheduleEnabled].some(v=>v!==undefined&&typeof v!=="boolean")||
    (options.cron!==undefined||options.scheduleEnabled)&&options.cron!==snapshotCron)
    return {status:"invalid"};
  const {status,session}=await app.open(profile);
  if(status!=="ok")return {status};
  const enabled=options.scheduleEnabled===true;
  // Only reader is passed to managedMcp. No timer is installed, even when
  // the simulated host opts in and explicitly delivers scheduled events.
  return Object.freeze({status,
    reader:options.historyTools===true?session.historyTools({scheduleEnabled:enabled}):undefined,
    scheduled:session.scheduler({enabled}).scheduled});
}
