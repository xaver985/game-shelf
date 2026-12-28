// Managed, single-owner installation only. The RPC receives just a read
// function. Only a validated scheduled event may start a first archive.
import {vault} from "./vault.mjs";
import {tokenProvider} from "./oauth.mjs";
import {snapshotApplication} from "./snapshot-application.mjs";
import {changeSnapshotRevision} from "./snapshot-publication.mjs";
import {archiveReader} from "./snapshot-query.mjs";
import {HistoryError} from "./snapshot-tools.mjs";
import {retentionWindow} from "./snapshot-retention.mjs";
import {inspectEvent,emptySchedule} from "./snapshot-schedule-local.mjs";

const enabled=env=>env.HISTORY_MODE==="daily";
const ready=config=>["ITAD_CLIENT_ID","ITAD_CLIENT_SECRET","ITAD_API_KEY","STEAM_ID64","STEAM_API_KEY"]
  .every(k=>typeof config?.[k]==="string"&&config[k].length);
const unavailable=()=>new HistoryError("History profile unavailable. Check setup and archive provisioning.");
const changed=()=>new HistoryError("Account changed. Reopen the active profile and start a new query.");

async function ledger(db){
  // Require completed migrations, including retention. Never adopt an
  // existing archive merely because it happens to be the latest one.
  const row=await db.prepare(`SELECT
    (SELECT revision FROM snapshot_active_revision) AS active,
    EXISTS(SELECT 1 FROM snapshot_revisions WHERE typeof(seq)<>'integer' OR seq<=0) AS bad,
    (SELECT count(*) FROM snapshot_cleanup_v6) AS floors`).bind().first();
  if(!row||row.bad!==0)throw unavailable();
  return row;
}

// Caller holds the same short vault lock as /save and token rotation.
// Persist the proposed pair before advancing the immutable ledger. Nothing
// can collect/read under the new identity until the final config is saved.
// An interruption can therefore resume the exact pair, never pick a tip.
async function advance(env,store,config,settings=config){
  const previous=config.historyRevision??null;
  const pending=config.historyNext;
  const row=await ledger(env.DB);
  if(!pending&&previous===null&&row.active!==null)throw unavailable();
  const next=pending??crypto.randomUUID();
  if(!pending){
    const result=await store.put("config",{...config,historyNext:next});
    if(!result?.success)throw unavailable();
  }
  const change=await changeSnapshotRevision(env.DB,{key:env.VAULT_KEY,previous,next});
  if(!["ok","already_active"].includes(change.status))throw unavailable();
  const updated={...settings,historyRevision:next};
  delete updated.historyNext;
  return updated;
}

// On an installation which has ever collected, retire the previous scope
// even if history is now off. Normal token refresh never calls this hook.
export async function beforeIdentityChange(env,store,config,settings=config){
  if(!config.historyRevision&&!config.historyNext)return settings;
  return advance(env,store,config,settings);
}

function application(env){
  return snapshotApplication(env.DB,{key:env.VAULT_KEY});
}
function denyRequest(){throw unavailable();}

async function current(store,revision){
  const actual=await store.get("config");
  if(!actual||actual.historyNext||actual.historyRevision!==revision)throw changed();
}

export function managedHistory(env,store,config){
  if(!enabled(env)&&env.HISTORY_MODE!=="read")return;
  // Lazy even when enabled. Discovery and all 15 original calls do not
  // depend on the availability of the optional history tables.
  return async(name,args)=>{
    const revision=config.historyRevision;
    if(config.historyNext)throw unavailable();
    let reader;
    if(!revision){
      if((await ledger(env.DB)).active!==null)throw unavailable();
      reader=archiveReader(null,{clock:Date.now},null,()=>emptySchedule(enabled(env),Date.now()));
    }else{
      const opened=await application(env).open({revision,env:{},request:denyRequest});
      if(opened.status!=="ok")throw unavailable();
      reader=opened.session.historyTools({scheduleEnabled:enabled(env),maintenance:true});
    }
    const value=await reader(name,args);
    await current(store,revision);
    return value;
  };
}

async function configured(store,config){
  if(!ready(config))return false;
  const token=await store.read();
  return !!token?.access&&token.client===config.ITAD_CLIENT_ID;
}

async function bootstrap(env,store){
  return store.lock(async()=>{
    const config=await store.get("config");
    if(!await configured(store,config))return;
    if(config.historyRevision&&!config.historyNext)return config;
    const next=await advance(env,store,config);
    if(!(await store.put("config",next))?.success)throw unavailable();
    return next;
  },{wait:true});
}

// Log once per native invocation. Phase and timing come only from literal
// branches here and in inspectEvent. Never serialize a controller, result,
// provider reason, profile, timestamp or exception.
const jobStates=new Set(["disabled","invalid","early","expired","unconfigured","account_changed",
  "due","running","recoverable","sealed","waiting","stopped","superseded","complete","unconfirmed"]);

export async function scheduledHistory(event,env){
  let phase="mode",timing="unchecked";
  function finish(value){
    const state=value.maintenance?.status;
    try{
      console.log({event:"gameshelf.history.scheduled",phase,timing,
        status:jobStates.has(value.status)?value.status:"unconfirmed",
        maintenance:["clear","pending","review","unconfirmed"].includes(state)?state:"not_run"});
    }catch{} // A logging failure must not change delivery or publication.
    return value;
  }
  if(!enabled(env))return finish({status:"disabled"});
  phase="event";
  const fixed={cron:event?.cron,scheduledTime:event?.scheduledTime};
  const started=Date.now(),window=retentionWindow(started);
  const check=inspectEvent(fixed,started);
  timing=check.timing;
  if(check.status)return finish({status:check.status});
  phase="bindings";
  if(!env.DB||!env.VAULT_KEY||!env.PUBLIC_ORIGIN||!env.ACCESS_TEAM_DOMAIN||!env.ACCESS_AUD)
    return finish({status:"unconfigured"});
  try{
    phase="vault";
    const store=await vault(env);
    let config=await store.get("config");
    if(!config?.historyRevision||config.historyNext){
      phase="bootstrap";
      config=await bootstrap(env,store);
    }else{
      phase="profile";
      if(!await configured(store,config))config=null;
    }
    if(!config)return finish({status:"unconfigured"});
    const revision=config.historyRevision;
    const scoped={lock:store.lock,write:store.write,async read(){
      const token=await store.read();
      await current(store,revision);
      return token;
    }};
    // Use the same lease and raw Retry-After accounting for refresh as
    // for the list and price requests. No network calls during bootstrap.
    phase="open";
    const opened=await application(env).open({revision,env:config,request:(...args)=>fetch(...args),
      accessFor:send=>tokenProvider(config,scoped,send)});
    if(opened.status!=="ok")return finish({status:opened.status});
    // The managed plan opts into one bounded invocation. Leave time for
    // a five-minute acquisition lease, publication and maintenance under
    // the 15-minute wall limit. Bare daily remains single-delivery.
    const retryBy=started+8*60000;
    async function waitForRetry(at){
      const now=Date.now();
      if(!Number.isSafeInteger(at)||at>retryBy||now>retryBy)throw Error("Later delivery required");
      if(at>now)await new Promise(resolve=>setTimeout(resolve,at-now));
      if(Date.now()>retryBy)throw Error("Late wake");
      await current(store,revision);
    }
    phase="job";
    const scheduler=opened.session.scheduler({enabled:true,retryBy,
      waitForRetry:env.HISTORY_RETRY==="bounded"?waitForRetry:undefined});
    const job=await scheduler.scheduled(fixed);
    // Only a valid delivery for this day and profile can run maintenance.
    // It is independent of the upstream cooldown and cannot replay a job.
    if(!["complete","waiting","stopped","due","recoverable"].includes(job.status)||
      retentionWindow(Date.now())?.today!==window.today)return finish(job);
    phase="maintenance";
    const maintenance=await opened.session.maintain(window,started+14*60000);
    return finish({...job,maintenance});
  }catch{return finish({status:"unconfirmed"});}
}
