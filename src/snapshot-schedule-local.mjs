// Opt-in, event-driven schedule. No timer, automatic network fallback,
// deployment trigger or public route. A retry re-delivers the original slot.
import {retentionWindow} from "./snapshot-retention.mjs";
import {snapshotAttemptKey} from "./snapshot-store.mjs";
import {retryDeadline} from "./values.mjs";
import {scheduleJournal} from "./snapshot-job-local.mjs";

export const snapshotCron="45 0 * * *";
const minute=60000,lease=5*minute,limit=3;
const slot=date=>Date.parse(date+"T08:45:00+08:00");
const day=ms=>retentionWindow(ms)?.today;
const result=status=>({status});

// Sort beyond every supported Beijing date without binding an unsafe
// integer or Infinity to SQLite. Never offer the sentinel to a host timer.
const beyondCalendar=Number.MAX_SAFE_INTEGER;
function waitState(base,at,retryAt,reason="cooldown"){
  if(retryAt===beyondCalendar)
    return {...base,status:"waiting",reason:"cooldown_out_of_range",retryAt:null};
  return {...base,status:at<retryAt?"waiting":"due",reason,retryAt};
}

// Validate before the Worker initializes its profile and again at claim time.
// The expression identifies a UTC minute. Keep the original milliseconds
// for admission, including on retries. The journal and view still use the
// single canonical slot for this profile and Beijing date.
export function inspectEvent(event,at){
  if(event?.cron!==snapshotCron)return {status:"invalid",timing:"other_cron"};
  const time=event.scheduledTime,date=day(time),today=day(at);
  if(!date||!today)return {status:"invalid",timing:"invalid_time"};
  const start=slot(date);
  if(time<start||time>=start+minute)return {status:"invalid",timing:"outside_minute"};
  const timing=time===start?"aligned":"within_minute";
  if(time>at)return {status:"early",timing};
  return {status:date===today?null:"expired",timing};
}

export function eventStatus(event,at){
  return inspectEvent(event,at).status;
}

export function emptySchedule(enabled,at){
  return enabled?view(day(at),null,at):result("disabled");
}

function view(date,row,at){
  const base={date,scheduledTime:slot(date),attempts:row?.tries??0};
  if(!row?.ticket){
    if(at<base.scheduledTime)return {...base,status:"early"};
    if(row?.blocked_until>at)return waitState(base,at,row.blocked_until);
    return {...base,status:"due"};
  }
  const details={...base,startedAt:row.started,finishedAt:row.finished,outcome:row.outcome,reason:row.reason};
  if(row.phase==="running"){
    if(row.due>at)return {...details,status:"running",leaseUntil:row.due};
    if(row.tries<limit&&row.blocked_until>at)
      return waitState(details,at,row.blocked_until);
    return {...details,status:row.tries===limit?"stopped":"recoverable",reason:"lease_expired"};
  }
  if(row.phase==="waiting"){
    const retryAt=Math.max(row.due,row.blocked_until??0);
    return waitState(details,at,retryAt,retryAt>row.due?"cooldown":row.reason);
  }
  if(row.phase==="stopped"&&row.blocked_until===beyondCalendar)
    return {...details,status:"stopped",reason:"cooldown_out_of_range",retryAt:null};
  return {...details,status:row.phase};
}

function notBefore(diagnostics,finished){
  const seconds=Math.max(diagnostics?.maxRetryAfterSeconds??0,diagnostics?.error?.retryAfterSeconds??0);
  return seconds>0?finished+seconds*1000:null;
}

// Whole-run retry policy. Provider pagination, sibling cancellation and
// the shared 401 refresh remain entirely inside the original collector.
function decision(date,row,saved,at){
  const {status,diagnostics={},restartRequired=false}=saved;
  const outcome=status==="already_published"?"published":status;
  if(["published","additional"].includes(outcome))return {phase:"complete",outcome,reason:null};
  const {error}=diagnostics,cooldown=notBefore(diagnostics,row.finished);
  const code=error?.status;
  const reason=restartRequired?"restart_required":code?"http_"+code:error?.code??outcome;
  const temporary=code?code===408||code===429||code>=500:
    ["connection","timeout","invalid_json"].includes(error?.code)||
    error?.code==="invalid_response"&&!error.route;
  const retry=status==="partial"||status==="failed"&&(temporary||!code&&(restartRequired||cooldown!==null));
  const due=Math.max(row.finished+minute*2**(row.tries-1),cooldown??0);
  const stop={phase:"stopped",outcome,reason,cooldown};
  if(!retry||row.restarted||row.tries>=limit||day(Math.max(due,at))!==date)return stop;
  return {phase:"waiting",outcome,reason,cooldown,due,restarted:restartRequired};
}

export function localSchedule({db,authority,keys,verify,sample,prepare,save,request},options){
  const enabled=options?.enabled===true,waitForRetry=options?.waitForRetry;
  const {clock}=authority,journal=scheduleJournal(db,keys);
  async function execute(mode,event){
    if(!enabled)return result("disabled");
    try{
      let last=-1;
      function now(){
        const ms=clock();
        if(!day(ms)||ms<last)throw Error("Clock changed");
        return last=ms;
      }
      const at=now(),{today:date,first}=retentionWindow(at);
      if(mode!=="status"){
        const invalid=eventStatus(event,at);
        if(invalid)return result(invalid);
      }
      const error=await verify();
      if(error)return result(error);
      if(!await journal.installed()){
        if(mode==="status")return view(date,null,at);
        await journal.install();
      }
      const read=async()=>{
        const row=await journal.read(date);
        const t=now();
        if(row.today!==day(t)||t<row.started||t<row.finished)throw Error("Uncertain job time");
        return row;
      };
      const inspect=async()=>view(date,await read(),now());
      const prior=await read(),state=view(date,prior,now());
      if(mode==="status")return state;
      if(day(last)!==date)return result("expired");
      if(state.status==="sealed"){
        if(mode==="checkpoint")return state;
        return await resume(prior);
      }
      if(!["due","recoverable"].includes(state.status))return state;

      const start=now(),until=start+lease;
      if(day(start)!==date)return result("expired");
      const ticket=await journal.claim(date,prior,start,until,first);
      if(!ticket)return await inspect();
      const row=await read();
      if(row.ticket!==ticket||row.phase!=="running")return result("superseded");
      if(day(last)!==date)return result("expired");
      if(last>=until)return view(date,row,last);

      // A lease covers acquisition only. Retrying a sealed packet never
      // obtains a new lease, changes its observation time or calls a source.
      let run,pack,blockedUntil,uncertain=false;
      // An earlier in-flight response may arrive after this acquisition
      // started. Check admission for each source call, including retries.
      // Observe the raw 429 before the collector's post-response lease check.
      async function send(url,init){
        let current;
        try{current=await read();}
        catch(error){uncertain=true;throw error;}
        if(current.ticket!==ticket||current.phase!=="running"||last>=until){
          uncertain=true;
          throw Error("Acquisition unavailable");
        }
        if(current.blocked_until>last){
          blockedUntil=current.blocked_until;
          throw Error("Waiting for provider");
        }
        const response=await request(url,init);
        if(response.status===429){
          const deadline=retryDeadline(response,now());
          if(deadline!==undefined){
            const retryAt=day(deadline)?deadline:beyondCalendar;
            try{
              if(!await journal.notice(date,retryAt))uncertain=true;
            }catch{uncertain=true;}
          }
        }
        return response;
      }
      try{
        // Stop admission to later provider calls when this lease expires.
        const sampleData=await sample(now,()=>!uncertain&&!blockedUntil&&now()<until?authority.account():null,send);
        if(now()>=until)return result("superseded");
        const attemptId=await identity(ticket);
        run=sampleData.run;
        pack=await prepare(sampleData,date,attemptId);
      }catch{
        const error=await verify();
        if(error)return result(error);
        const end=now(),due=blockedUntil??end+minute*2**(row.tries-1);
        if(end>=until)return result("superseded");
        if(uncertain)return result("unconfirmed");
        const retry=!run&&!row.restarted&&row.tries<limit&&day(due)===date;
        // A local admission pause is not an observed provider failure.
        const change={phase:retry?"waiting":"stopped",outcome:blockedUntil?"deferred":"failed",
          reason:blockedUntil?"cooldown":run?"preparation":"collection",due:retry?due:null};
        if(!await journal.settle(row,change,end))return result("superseded");
        return await inspect();
      }
      const started=Date.parse(run.startedAt),finished=Date.parse(run.finishedAt);
      // A pause before publication must not forget a server's backoff.
      if(!await journal.seal(ticket,pack,started,finished,notBefore(run.diagnostics,finished),now))
        return result(await verify()??"superseded");
      const ready=await read();
      if(ready.ticket!==ticket||ready.phase!=="sealed")return view(date,ready,now());
      if(mode==="checkpoint"&&day(last)===date)return view(date,ready,now());
      return await resume(ready);

      function identity(ticket){
        return snapshotAttemptKey({...authority,attemptId:"schedule/v1/"+date+"/"+ticket});
      }
      async function resume(sealed){
        const pack=await journal.restore(sealed);
        if(!pack)return inspect(); // Another delivery already settled this packet.
        const target={date,attemptId:await identity(sealed.ticket),envelopeId:pack.envelopeId};
        const saved=await save(pack,target,now(),true);
        if(!["published","already_published","additional","partial","failed","cross_midnight","expired"]
          .includes(saved.status))return result(saved.status);
        // Keep the sealed bytes on any uncertain storage outcome. Replaying
        // them uses the existing exact registration and first-winner checks.
        await journal.settle(sealed,decision(date,sealed,saved,now()),now());
        return inspect();
      }
    }catch{return result(await verify()??"unconfirmed");}
  }
  // Waiting is available only to a host with an explicit retry policy.
  // An absent, interrupted or early wake leaves the durable deadline intact.
  async function scheduled(event){
    if(!enabled)return result("disabled");
    let fixed;
    try{fixed={cron:event?.cron,scheduledTime:event?.scheduledTime};}
    catch{return result("invalid");}
    let current=await execute("scheduled",fixed);
    if(typeof waitForRetry!=="function")return current;
    for(let i=0;i<limit;i++){
      if(options?.retryBy!==undefined&&clock()>options.retryBy)return current;
      if(current.status==="waiting"){
        // Tomorrow has its own event. Never sleep on a stale delivery.
        if(day(current.retryAt)!==current.date)return current;
        try{
          await waitForRetry(current.retryAt);
          if(clock()<current.retryAt)return execute("status");
        }catch{return execute("status");}
      }else if(current.status!=="due")break;
      if(options?.retryBy!==undefined&&clock()>options.retryBy)return execute("status");
      current=await execute("scheduled",fixed);
    }
    return current;
  }
  return Object.freeze({
    status:()=>execute("status"),
    checkpoint:event=>execute("checkpoint",event),
    scheduled
  });
}
