// Shared server-side application. No HTTP route, ambient fetch or
// credentials lookup. Profiles come from the
// trusted host. Keep a revision across token refresh, mint a new one for
// every switch or authorization whose continuity cannot be established.
import {dealCache} from "./deal-cache.mjs";
import {sealLibrary,storeLibrary} from "./snapshot-library.mjs";
import {collectWithLibrary} from "./snapshot-collect.mjs";
import {prepareSnapshot,validSnapshotName} from "./snapshot-store.mjs";
import {changeSnapshotRevision,snapshotIndexKeys} from "./snapshot-publication.mjs";
import {snapshotHistory} from "./snapshot-history.mjs";
import {applicationReport} from "./snapshot-history-compare.mjs";
import {maintainHistory,retentionStatus} from "./snapshot-cleanup-worker.mjs";
import {retentionWindow} from "./snapshot-retention.mjs";
import {archiveReader} from "./snapshot-query.mjs";
import {localSchedule} from "./snapshot-schedule-local.mjs";
import {selectDays} from "./snapshot-days.mjs";

const state=status=>({status});
const day=ms=>retentionWindow(ms)?.today;

// Retain the opaque revision with the host's profile, never a display name,
// cache revision, provider ID or access token in a snapshot index.
export function newSnapshotProfile(source){
  const env=source?.env&&Object.freeze({...source.env});
  return Object.freeze({...source,env,revision:crypto.randomUUID()});
}

export function snapshotApplication(db,{key,clock=Date.now}){
  async function connect(profile,previous){
    const {revision,request,env,subscriptions,checks,accessFor}=profile??{};
    if(!validSnapshotName(revision)||revision===previous||typeof request!=="function"||
      !env||typeof clock!=="function"||subscriptions!==undefined&&typeof subscriptions!=="function"||
      accessFor!==undefined&&typeof accessFor!=="function"||checks!==undefined&&typeof checks!=="function")return state("invalid");
    const scope=Object.freeze({account:revision,market:"CN",currency:"CNY",source:"itad",group:"paid",version:1});
    const config={...env};
    let keys;
    try{keys=await snapshotIndexKeys({scope,key});}
    catch{return state("invalid");}
    // Opening a profile is read-only. Only explicit creation or a switch
    // can append to the existing, durable, single-active-revision ledger.
    if(previous!==undefined){
      const changed=await changeSnapshotRevision(db,{key,previous,next:revision});
      if(!["ok","already_active"].includes(changed.status))return changed;
    }
    let closed=false;
    const account=()=>closed?null:revision;
    async function verify(){
      if(closed)return "account_changed";
      try{
        const row=await db.prepare("SELECT revision FROM snapshot_active_revision").bind().all();
        if(!row?.success||!Array.isArray(row.results)||row.results.length>1)return "unconfirmed";
        if(closed||row.results[0]?.revision!==keys.revision)return "account_changed";
        return null;
      }catch{return "unconfirmed";}
    }
    const error=await verify();
    if(error)return state(error);
    const authority={scope,key,clock,account};
    const history=snapshotHistory(db,authority);
    // Only mappings are cached. A new session has no prior account cache.
    const cache=dealCache(null,revision);

    async function switchAccount(next){
      if(closed)return state("account_changed");
      const result=await connect(next,revision);
      if(result.status==="ok"||result.status==="account_changed")closed=true;
      return result;
    }

    function sample(time,owner=account,send=request){
      const source=accessFor?{...config,getAccess:accessFor(send)}:config;
      return collectWithLibrary(source,{account:owner,clock:time,request:send,cache,subscriptions:subscriptions?.(scope)});
    }

    async function prepare({run,library},date,attemptId){
      const pack=await prepareSnapshot(run,{...authority,date,attemptId});
      if(library?.length)pack.library=await sealLibrary(key,keys,date,pack.envelopeId,run,library);
      return pack;
    }

    // Both manual and scheduled observations enter through this exact
    // registration, full readback and conditional publication path.
    async function save({library,...pack},target,reportAt,scheduled=false){
      const {date}=target;
      const saved=await history.stage(pack,target);
      if(saved.status!=="ok")return state(saved.status);
      if(!saved.ready)return state("unconfirmed");
      // Use the authenticated round trip, including diagnostics for an
      // empty, failed, incomplete or mixed-midnight collection.
      const {attempt}=selectDays(saved.run,[],reportAt);
      const {reference,sequence,candidate}=saved;
      if(library)await storeLibrary(db,keys,date,sequence,pack.envelopeId,library);
      const details={date,reference,sequence,attempt,candidate,diagnostics:saved.run.diagnostics,
        ...(scheduled&&saved.run.restartRequired?{restartRequired:true}:{})};
      if(!candidate||!attempt.complete){
        const status=attempt.gaps.includes("cross_midnight")?"cross_midnight":
          saved.run.status==="failed"?"failed":"partial";
        return {status,...details};
      }
      const published=await history.publish(target);
      // A different winner is a normal additional sample only after
      // confirmation that the current official package is readable.
      if(published.status==="conflict"){
        const winner=await history.official({date});
        return winner.status==="ok"?{status:"additional",...details}:state(winner.status);
      }
      if(["published","already_published","expired"].includes(published.status))
        return {status:published.status,...details};
      return state(published.status);
    }

    function scheduler(options){
      return localSchedule({db,authority,keys,verify,sample,prepare,save,request},options);
    }

    async function collect(){
      const error=await verify();
      if(error)return state(error);
      try{
        const sampleData=await sample(clock),{run}=sampleData;
        const date=day(Date.parse(run.startedAt)),reportAt=clock();
        if(!date||!day(reportAt)||reportAt<Date.parse(run.finishedAt))return state("unconfirmed");
        const attemptId=crypto.randomUUID();
        const pack=await prepare(sampleData,date,attemptId);
        const target={date,attemptId,envelopeId:pack.envelopeId};
        return await save(pack,target,reportAt);
      }catch{return state(await verify()??"unconfirmed");}
    }

    async function report(options={}){
      try{
        const {date=day(clock()),baselineDate,view,reference,limit,cursor}=options;
        const error=await verify();
        if(error)return state(error);
        const claims=checks?checks(scope):[];
        if(!Array.isArray(claims))return state("invalid");
        return await applicationReport(db,authority,{date,baselineDate,view,reference,limit,cursor},claims);
      }catch{return state(await verify()??"unconfirmed");}
    }

    // Export a read-only capability, never the session or its write methods.
    function historyTools({scheduleEnabled=false,maintenance=false}={}){
      const schedule=scheduler({enabled:scheduleEnabled});
      const status=maintenance?async()=>({...await schedule.status(),maintenance:await retentionStatus(db,keys,clock)}):schedule.status;
      return archiveReader(db,authority,()=>checks?checks(scope):[],status);
    }

    const maintain=(window,deadline)=>maintainHistory(db,authority,window,deadline);
    const session=Object.freeze({switchAccount,collect,report,scheduler,historyTools,maintain,
      list:history.list,read:history.read,official:history.official,register:history.register});
    return {status:"ok",session};
  }
  return Object.freeze({create:profile=>connect(profile,null),open:profile=>connect(profile)});
}
