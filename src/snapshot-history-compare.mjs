// Local report input only. Never recover, publish, or change registrations
// as a side effect of reading an incomplete series.
import {readLibraries} from "./snapshot-library.mjs";
import {snapshotHistory} from "./snapshot-history.mjs";
import {snapshotContext} from "./snapshot-store.mjs";
import {publicationPin,snapshotIndexKeys} from "./snapshot-publication.mjs";
import {age,retentionWindow} from "./snapshot-retention.mjs";
import {encodeSnapshot,snapshotBytes} from "./snapshot-codec.mjs";
import {comparePublishedSnapshots} from "./snapshot-compare.mjs";
import {assessPublishedSnapshots,assessApplicationSnapshots} from "./snapshot-assessment.mjs";
import {timestamp} from "./values.mjs";

const maxRounds=64,maxBytes=24*1024*1024;
class Unavailable extends Error {}
function stop(status){throw new Unavailable(status);}
function checked(result){
  switch(result.status){
    case "ok":return result;
    case "missing":case "expired":case "account_changed":stop(result.status);
    case "pending":case "incomplete":case "incomplete_index":stop("partial");
    case "ineligible":case "corrupt":case "conflict":stop("conflict");
    default:stop("unconfirmed");
  }
}

// A legacy reservation has no readable owner. Only ask whether an
// unassigned package exists on either date. Never attribute it to the
// active account, read its content or reveal its identity or count.
const applicationFields=`,
      q.seq AS priorRegistered,h.last_seq AS priorUpper,h.damaged AS priorDamaged,
      (SELECT hex(reference) FROM snapshot_evidence WHERE scope=p.scope AND archive_day=p.archive_day
        AND seq=1) AS priorAnchor,
      EXISTS (SELECT 1 FROM snapshot_attempts a WHERE a.archive_day IN (o.archive_day,p.archive_day)
        AND NOT EXISTS (SELECT 1 FROM snapshot_evidence x
          WHERE x.attempt=a.attempt AND x.envelope=a.envelope AND x.archive_day=a.archive_day)) AS unresolved`;
const applicationJoins=`
    LEFT JOIN snapshot_evidence q ON q.scope=p.scope AND q.archive_day=p.archive_day
      AND q.attempt=p.attempt AND q.envelope=p.envelope
    LEFT JOIN snapshot_evidence_days h ON h.scope=p.scope AND h.archive_day=p.archive_day`;

// The ordinary reader requires an indexed winner. The application can
// display a separately authenticated legacy publication, but a missing
// registration never upgrades that observation to confirmed coverage.
function verifyDay(upper,anchor,damaged,registered,allowLegacy){
  if(registered===null&&allowLegacy){
    if(upper===null&&anchor===null&&damaged===null)return;
  }else if(!Number.isSafeInteger(registered)||registered<1||registered>upper)stop("partial");
  if(!anchor||damaged!==0||!Number.isSafeInteger(upper)||upper<1||
    upper+(registered===null?1:0)>maxRounds)stop("partial");
}

// A cursor pins the first page, not the entire comparison. Pin all
// official locator columns, day heads and registrations in one SQL view.
async function boundary(db,{scopeId,revision},date,baselineDate,before,application){
  // The application also distinguishes a registered attempt with no
  // publication yet from a date that has never been collected.
  const dayJoin=application?"d.scope=? AND d.archive_day=?":"d.scope=o.scope AND d.archive_day=o.archive_day";
  const result=await db.prepare(`SELECT r.revision,r.edits,date('now','+8 hours') AS today,
      (SELECT first_day FROM snapshot_cleanup_v6) AS floor,
      o.revision AS winnerRevision,o.version AS winnerVersion,
      o.attempt AS winnerAttempt,o.envelope AS winnerEnvelope,hex(o.reference) AS winner,
      p.revision AS priorRevision,p.version AS priorVersion,
      p.attempt AS priorAttempt,p.envelope AS priorEnvelope,hex(p.reference) AS prior,
      e.seq AS registered,
      d.last_seq AS upper,d.damaged,
      (SELECT hex(reference) FROM snapshot_evidence WHERE scope=o.scope AND archive_day=o.archive_day
        AND seq=1) AS anchor${application?applicationFields:""}
    FROM snapshot_active_revision r
    LEFT JOIN snapshot_official o ON o.scope=? AND o.archive_day=?
    LEFT JOIN snapshot_official p ON p.scope=? AND p.archive_day=?
    LEFT JOIN snapshot_evidence e ON e.scope=o.scope AND e.archive_day=o.archive_day
      AND e.attempt=o.attempt AND e.envelope=o.envelope
    LEFT JOIN snapshot_evidence_days d ON ${dayJoin}${application?applicationJoins:""}`)
    .bind(scopeId,date,scopeId,baselineDate,...(application?[scopeId,date]:[])).all();
  if(!result?.success||!Array.isArray(result.results)||result.results.length>1)stop("unconfirmed");
  const row=result.results[0];
  if(row?.revision!==revision)stop("account_changed");
  if(row.today!==date)stop("unconfirmed");
  if(row.floor!==null&&baselineDate<row.floor)stop("expired");
  if(application&&!row.winner&&row.upper!==null)stop("partial");
  if(!row.winner||!row.prior)stop("missing");
  if(row.winnerRevision!==revision||row.priorRevision!==revision||
    row.winnerVersion!==1||row.priorVersion!==1)stop("conflict");
  if(before&&Object.keys(before).some(k=>before[k]!==row[k]))stop("unconfirmed");
  const legacy=application&&row.unresolved===1;
  verifyDay(row.upper,row.anchor,row.damaged,row.registered,legacy);
  if(application){
    if(![0,1].includes(row.unresolved))stop("unconfirmed");
    verifyDay(row.priorUpper,row.priorAnchor,row.priorDamaged,row.priorRegistered,legacy);
  }
  return row;
}

// Completion and sampling must agree on the latest attempt. A stale
// reference is never an instruction to fall back to the supplied attempt.
function latest(rounds,reference){
  const target=reference===undefined?rounds.reduce((a,b)=>{
    if(b.end!==a.end)return b.end>a.end?b:a;
    // Stable presentation for equivalent samples with different row order.
    // selectDays separately rejects unequal evidence at identical times.
    return encodeSnapshot(b.run)<encodeSnapshot(a.run)?b:a;
  }):
    rounds.find(item=>item.reference===reference);
  if(!target)stop("invalid");
  for(const item of rounds){
    if(item.end===target.end&&item.observed===target.observed)continue;
    if(item.end<target.end&&item.observed<target.observed)continue;
    if(item.end>target.end&&item.observed>target.observed)stop("stale");
    stop("conflict");
  }
  return target.run;
}

// Both dates must have an authenticated publication. "official" compares
// winners. "latest" describes an attempt, with today's winner still pinned.
// No caller cursor: only a fresh, complete walk can establish the evidence.
export function compareSnapshotHistory(db,authority,request){
  return readComparison(db,authority,request,comparePublishedSnapshots);
}

// Same pinned walk. No caller-supplied coverage, identities or checkout
// assertions can upgrade the authenticated historical observations.
export function assessSnapshotHistory(db,authority,request){
  return readComparison(db,authority,request,assessPublishedSnapshots);
}

// Only the host can supply local checkout evidence. Request fields never
// decide historical coverage, account identity or permission to buy.
export function applicationReport(db,authority,request,checks){
  return readComparison(db,authority,request,assessApplicationSnapshots,checks);
}

async function readComparison(db,authority,request,project,checks){
  const application=project===assessApplicationSnapshots;
  let base,clock,date,baselineDate,limit,view,reference,keys;
  try{
    ({date,baselineDate,limit=10,view="official",reference}=request);
    if(request.cursor!==undefined||!Number.isInteger(limit)||limit<1||limit>20||
      !["official","latest"].includes(view)||reference!==undefined&&
      (view!=="latest"||typeof reference!=="string"))return {status:"invalid"};
    ({clock=Date.now}=authority);
    if(typeof clock!=="function")return {status:"invalid"};
    base=snapshotContext({...authority,date});
    if(baselineDate===undefined)baselineDate=new Date(Date.parse(date+"T00:00:00Z")-86400000).toISOString().slice(0,10);
    if(baselineDate>=date)return {status:"invalid"};
    keys=await snapshotIndexKeys(base);
  }catch{return {status:"invalid"};}

  let last=-1,stopped;
  function now(){
    if(stopped)stop(stopped);
    let ms,active;
    try{ms=clock();}catch{}
    try{active=base.account();}catch{}
    const window=retentionWindow(ms);
    if(active!==base.scope.account)stopped="account_changed";
    else if(!window||ms<last)stopped="unconfirmed";
    else if(age(baselineDate,window)==="invalid")stopped="invalid";
    else if(age(baselineDate,window)==="expired")stopped="expired";
    else if(date!==window.today)stopped="stale";
    if(stopped)stop(stopped);
    return last=ms;
  }
  try{
    now();
    const before=await boundary(db,keys,date,baselineDate,null,application);
    const history=snapshotHistory(db,{...base,clock:now});
    // Bind the authenticated reads too. A temporarily substituted valid
    // publication might otherwise be restored before the final boundary.
    const prior=checked(await history.official({date:baselineDate,[publicationPin]:{
      attempt:before.priorAttempt,envelope:before.priorEnvelope,reference:before.prior
    }})).run;
    const official=checked(await history.official({date,[publicationPin]:{
      attempt:before.winnerAttempt,envelope:before.winnerEnvelope,reference:before.winner
    }})).run;
    const walk=walker(history,limit,application,now,application?0:snapshotBytes(encodeSnapshot(prior)));
    let baseline;
    if(application)baseline=await walk(baselineDate,prior,before.priorRegistered,before.priorUpper);
    const rounds=await walk(date,official,before.registered,before.upper);
    // A fully stored diagnostic can explain an earlier attempt, but never
    // stand in for a complete latest observation or authorize a fallback.
    const candidates=rounds.filter(item=>item.candidate);
    let current=official;
    if(view==="latest"){
      if(reference!==undefined&&rounds.some(item=>item.reference===reference&&!item.candidate))stop("partial");
      current=latest(candidates,reference);
      const end=timestamp(current.finishedAt),observed=timestamp(current.prices.observedAt);
      if(rounds.some(r=>!r.candidate&&(r.end>=end||r.observed>=observed)))stop("partial");
    }
    await boundary(db,keys,date,baselineDate,before,application);
    const coverage=application&&before.unresolved===0?"confirmed":"unknown";
    const result=project(current,official,prior,rounds.map(r=>r.run),now(),
      view==="official"?"official":"attempt",application?{
        coverage,checks,baseline:baseline.map(r=>r.run)
      }:undefined);
    if(result.status!=="ok")return result;
    function summary(day,records){
      const complete=records.filter(r=>r.candidate).length;
      const failed=records.filter(r=>r.run.status==="failed").length;
      return {date:day,registered:records.filter(r=>r.reference!==null).length,complete,
        partial:records.length-complete-failed,failed};
    }
    const inventory=application?{today:summary(date,rounds),baseline:summary(baselineDate,baseline)}:undefined;
    return {...result,verifiedRounds:rounds.length,coverage,...(inventory?{inventory}:{})};
  }catch(error){
    return {status:stopped??(error instanceof Unavailable?error.message:"unconfirmed")};
  }
}

// One shared walk and size budget for the report and both archive dates.
function walker(history,limit,application,now,bytes=0){
  return async function walk(day,winner,registered,upper){
    const rounds=[];
    let cursor,remaining=upper??0;
    function add(run,candidate,reference,sequence){
      bytes+=snapshotBytes(encodeSnapshot(run));
      if(bytes>maxBytes)stop("partial");
      const end=timestamp(run.finishedAt);
      if(application&&end>now())stop("unconfirmed");
      rounds.push({run,candidate,reference,sequence,end,observed:timestamp(run.prices?.observedAt)});
    }
    if(winner&&registered===null)add(winner,true,null);
    if(upper===null)return rounds;
    do{
      const page=checked(await history.list({date:day,limit,cursor}));
      if(page.upper!==upper||!page.items.length)stop("unconfirmed");
      for(const item of page.items){
        if(item.sequence!==remaining--)stop("partial");
        if(item.state==="pending")stop("partial");
        // The official locator has already authenticated the winner.
        const result=item.sequence===registered?{candidate:true,ready:true,run:winner}:
          checked(await history.read({date:day,reference:item.reference}));
        if(item.state!=="ready_unverified"||!result.ready)stop("unconfirmed");
        if(!application&&!result.candidate)stop("partial");
        add(result.run,result.candidate,item.reference,item.sequence);
      }
      cursor=page.nextCursor;
    }while(cursor);
    if(remaining!==0)stop("partial");
    return rounds;
  };
}

// Managed, read-only archive queries. Today controls retention even when the
// selected observation and the preceding winner are both historical.
async function archiveHead(db,keys,date,window,includePrior){
  const {revision,scopeId}=keys;
  const data=await db.prepare(`SELECT r.revision,r.edits,date('now','+8 hours') AS today,
      (SELECT first_day FROM snapshot_cleanup_v6) AS floor,
      o.revision AS owner,o.version,o.attempt,o.envelope,hex(o.reference) AS winner,
      d.last_seq AS upper,d.damaged,e.seq AS registered,
      (SELECT hex(reference) FROM snapshot_evidence WHERE scope=d.scope
        AND archive_day=d.archive_day AND seq=1) AS anchor,
      EXISTS (SELECT 1 FROM snapshot_attempts a WHERE a.archive_day=?
        AND NOT EXISTS (SELECT 1 FROM snapshot_evidence x
          WHERE x.attempt=a.attempt AND x.envelope=a.envelope AND x.archive_day=a.archive_day)) AS unresolved,
      (SELECT max(archive_day) FROM snapshot_official WHERE scope=? AND archive_day>=?
        AND archive_day<? AND ?=1) AS prior
    FROM snapshot_active_revision r
    LEFT JOIN snapshot_official o ON o.scope=? AND o.archive_day=?
    LEFT JOIN snapshot_evidence_days d ON d.scope=? AND d.archive_day=?
    LEFT JOIN snapshot_evidence e ON e.scope=o.scope AND e.archive_day=o.archive_day
      AND e.attempt=o.attempt AND e.envelope=o.envelope`)
    .bind(date,scopeId,window.first,date,Number(includePrior),scopeId,date,scopeId,date).all();
  if(!data?.success||data.results?.length!==1)stop("unconfirmed");
  const row=data.results[0];
  if(row.revision!==revision)stop("account_changed");
  if(row.today!==window.today)stop("unconfirmed");
  if(row.floor!==null&&row.floor>date)stop("expired");
  if(row.attempt!==null){
    if(row.owner!==revision||row.version!==1||!row.winner)stop("conflict");
    verifyDay(row.upper,row.anchor,row.damaged,row.registered,row.unresolved===1);
  }else if(row.upper!==null)verifyDay(row.upper,row.anchor,row.damaged,null,true);
  return row;
}

// The host projects a bounded response inside this fence. Neither dates nor
// history references supplied by a client can change the authenticated scope.
export async function archiveQuery(db,authority,{date,compare,at,listings=false},render){
  try{
    const {clock,account,scope}=authority;
    const window=retentionWindow(at);
    let last=at;
    function now(){
      const t=clock();
      if(account()!==scope.account)stop("account_changed");
      if(t<last||retentionWindow(t)?.today!==window.today)stop("stale");
      return last=t;
    }
    now();
    const keys=await snapshotIndexKeys(authority,true);
    const history=snapshotHistory(db,{...authority,clock:now});
    const walk=walker(history,20,true,now);
    const pins=[];
    async function dayRecord(day,prior){
      const state=age(day,window);
      if(state!=="retained")stop(state);
      const row=await archiveHead(db,keys,day,window,prior);
      pins.push({day,prior,row});
      const {attempt,envelope,winner,registered,upper}=row;
      const run=attempt===null?null:checked(await history.official({date:day,
        [publicationPin]:{attempt,envelope,reference:winner}})).run;
      const rounds=await walk(day,run,registered,upper);
      // Registration order is independent of the observation clock.
      const recent=rounds.slice().sort((a,b)=>b.end-a.end||b.observed-a.observed)[0];
      const conflict=recent&&rounds.some(r=>r!==recent&&(
        r.end===recent.end&&r.observed===recent.observed&&r.candidate!==recent.candidate||
        r.end<recent.end&&r.observed>=recent.observed||r.end===recent.end&&r.observed!==recent.observed));
      return {date:day,run,rounds,recent,conflict,unresolved:row.unresolved!==0,prior:row.prior,
        identity:run?[attempt,envelope,winner]:null,
        coverage:!run||row.unresolved?"unknown":"confirmed"};
    }
    const target=await dayRecord(date,compare&&!listings);
    // The isolated listing view pins yesterday even if there is no winner.
    // Never skip a missing day or scan further back for a better price.
    let previous=null;
    if(listings){
      if(target.recent&&date>window.first){
        const yesterday=new Date(Date.parse(date+"T00:00:00Z")-86400000).toISOString().slice(0,10);
        previous=await dayRecord(yesterday,false);
      }
    }else if(target.run&&target.prior){
      previous=await dayRecord(target.prior,false);
      if(!previous.run)stop("unconfirmed");
    }
    if(!listings&&previous&&target.coverage==="confirmed"&&previous.coverage==="confirmed")
      target.libraries=await readLibraries(db,authority.key,keys,[target,previous],now);
    const value=await render(target,previous,keys.tokenKey,pins.map(p=>p.row));
    // Recheck both heads, including nearest-prior selection, after paging
    // and signing. Do not return a page assembled from two revisions.
    for(const {day,prior,row} of pins.reverse()){
      const after=await archiveHead(db,keys,day,window,prior);
      if(Object.keys(row).some(k=>row[k]!==after[k]))stop("stale");
    }
    now();
    return value;
  }catch(error){
    return {status:error instanceof Unavailable?error.message:"unconfirmed"};
  }
}
