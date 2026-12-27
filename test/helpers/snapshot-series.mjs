// A synthetic daily history. All requests go through the real collector,
// codec, encryption, indexed registration and local publication interfaces.
import assert from "node:assert/strict";
import {expected,deal,id,sample} from "./snapshot-fixture.mjs";
import {prepareSnapshot} from "../../src/snapshot-store.mjs";
import {snapshotHistory} from "../../src/snapshot-history.mjs";
import {changeSnapshotRevision} from "../../src/snapshot-publication.mjs";

export const hour=3600000,day=24*hour;
export const atDate=ms=>new Date(ms+8*hour).toISOString().slice(0,10);
export const plan=amount=>({period:"month",price:{currency:"CNY",amount}});
export const offer=(amount,options={},shop=1)=>deal(shop,amount,{productId:"prod",renewal:"month",...options});
export const plans=[30,35,38].map((amount,i)=>offer(40+i,{renewal:plan(amount)}));
export const capture=(now,deals,finish=now+100,options={})=>sample({
  now,finish,wishes:[1],waitlist:[],prices:[{id:id(1),deals}],...options
});

export async function series(db,reportAt){
  const scope=expected.scope,key="X7Ab".repeat(16);
  const state={active:scope.account,time:reportAt};
  const authority={scope,key,account:()=>state.active,clock:()=>state.time};
  assert.equal((await changeSnapshotRevision(db,{key,previous:null,next:scope.account})).status,"ok");
  const history=snapshotHistory(db,authority);
  async function stage(run,client=db){
    const date=atDate(Date.parse(run.startedAt)),attemptId=crypto.randomUUID();
    const pack=await prepareSnapshot(run,{...authority,date,attemptId,reportAt:state.time,rowBudget:1024});
    const request={date,attemptId,envelopeId:pack.envelopeId};
    const result=await snapshotHistory(client,authority).stage(pack,request);
    return {...result,request,pack};
  }
  async function add(run,publish=false){
    const result=await stage(run);
    assert.equal(result.status,"ok");
    if(publish)assert.equal((await history.publish(result.request)).status,"published");
    return result.reference;
  }
  return {state,authority,history,add,stage};
}
