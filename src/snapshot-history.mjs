// Only this internal service is intended to supply a future report. The
// authority belongs to the caller hosting the service, never to a request.
import {snapshotContext} from "./snapshot-store.mjs";
import {publicationPin,publishSnapshot,readOfficialSnapshot,snapshotIndexKeys} from "./snapshot-publication.mjs";
import {listEvidence,readEvidence,recoverEvidence,registerStoredEvidence,stageEvidence} from "./snapshot-evidence.mjs";
import {age,retained,retentionWindow} from "./snapshot-retention.mjs";

export function snapshotHistory(db,{scope,key,account,clock=Date.now}){
  const identity={scope:{...scope},account,key};

  async function access(operation,request,pack){
    let stopped;
    function stop(status){
      stopped??=status;
      throw Error("History unavailable");
    }
    try{
      const {date,limit,cursor,reference,attemptId,envelopeId}=request;
      const base=snapshotContext({...identity,date});
      if(typeof clock!=="function")return {status:"invalid"};

      // Reuse the primitives' per-query account checks. Remember the first
      // rejection even if a lower-level recovery path catches the exception.
      function now(){
        if(stopped)stop(stopped);
        let ms,active;
        try{ms=clock();}catch{stop("unconfirmed");}
        const window=retentionWindow(ms);
        if(!window)stop("invalid");
        try{active=account();}catch{stop("account_changed");}
        if(active!==base.scope.account)stop("account_changed");
        const status=age(date,window);
        if(status!=="retained")stop(status);
        return ms;
      }
      const options={...base,account:()=>{now();return base.scope.account;},clock:now,reportAt:now(),
        limit,cursor,reference,attemptId,envelopeId,
        [publicationPin]:operation===readOfficialSnapshot?request[publicationPin]:undefined,
        [retained]:operation===stageEvidence||operation===recoverEvidence||
          operation===registerStoredEvidence||operation===listEvidence};
      const {revision}=await snapshotIndexKeys(base);
      async function boundary(){
        let check;
        try{
          check=await db.prepare(`SELECT revision,EXISTS (
            SELECT 1 FROM snapshot_cleanup_v6 WHERE
              (? >= first_day AND julianday(today)-julianday(?) BETWEEN 0 AND 29) IS NOT TRUE
          ) AS closed FROM snapshot_active_revision`).bind(date,date).all();
        }catch{stop("unconfirmed");}
        if(!check?.success||!Array.isArray(check.results))stop("unconfirmed");
        if(check.results.length!==1||check.results[0].revision!==revision)stop("account_changed");
        if(check.results[0].closed!==0)stop("expired");
      }
      await boundary();
      const result=operation===stageEvidence?await stageEvidence(db,pack,options):await operation(db,options);
      await boundary();
      now();
      return result;
    }catch{return {status:stopped??"invalid"};}
  }
  return Object.freeze({
    official:request=>access(readOfficialSnapshot,request),
    list:request=>access(listEvidence,request),
    read:request=>access(readEvidence,request),
    register:request=>access(registerStoredEvidence,request),
    recover:request=>access(recoverEvidence,request),
    stage:(pack,request)=>access(stageEvidence,request,pack),
    publish:request=>access(publishSnapshot,request)
  });
}
