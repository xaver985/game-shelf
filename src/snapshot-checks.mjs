// In-memory checkout evidence only. No provider, database or credential
// access. Each claim is bound to one normalized offer at one capture.
// Agreement on a name, price, game or store alone is never sufficient.
import {evidenceKey} from "./snapshot-days.mjs";
import {natural,shape,validateScope} from "./snapshot-validation.mjs";

const gates=["region","platform","activation","license","renewal","promotion","prerequisites"];
const relations=["owned","not_owned","base_only","dlc_only","partial_bundle","other_edition",
  "other_platform","subscription","unredeemed","activation_unknown","unknown"];
const target=(observedAt,finishedAt,gameId,offer)=>evidenceKey([observedAt,finishedAt,gameId,offer]);

export function indexChecks(checks,scope){
  const index=new Map();
  for(const check of checks){
    // A stale or foreign assertion has no authority over the current quote.
    // Invalid field values on a matching assertion are handled per field.
    try{
      shape(check,"scope observedAt finishedAt gameId offer validUntil","ownership conditions cost");
      validateScope(check.scope);
      if(evidenceKey(check.scope)!==evidenceKey(scope))continue;
      const key=target(check.observedAt,check.finishedAt,check.gameId,check.offer);
      if(!index.has(key))index.set(key,[]);
      index.get(key).push(check);
    }catch{ /* no identifiable target */ }
  }
  return (run,gameId,offer,at)=>{
    if(!run||!offer||!index.size)return [];
    const {observedAt,finishedAt}=run.summary;
    return (index.get(target(observedAt,finishedAt,gameId,offer))??[])
      .filter(c=>Number.isSafeInteger(c.validUntil)&&c.validUntil>at&&c.validUntil>run.end);
  };
}

// A listed amount is not a checkout total. Extra tax is zero only when
// explicitly included or assessed at zero. Never count renewal as a fee.
function checkout(cost,listed){
  try{
    shape(cost,"tax taxMinor feeMinor");
    const {tax,taxMinor,feeMinor}=cost;
    if(!["included","additional"].includes(tax)||!natural(taxMinor)||!natural(feeMinor)||
      tax==="included"&&taxMinor!==0)return null;
    const totalMinor=listed+taxMinor+feeMinor;
    if(!natural(totalMinor))return null;
    return {tax,taxMinor,feeMinor,totalMinor};
  }catch{return null;}
}

export function costs(checks,listed){
  const known=new Map();
  let invalid=false;
  for(const c of checks){
    if(c.cost===undefined)continue;
    const value=checkout(c.cost,listed);
    if(value)known.set(evidenceKey(value),value);
    else invalid=true;
  }
  if(!invalid&&known.size===1)return {status:"confirmed",...known.values().next().value};
  return {status:known.size>1?"conflict":invalid?"invalid":"unknown",totalMinor:null};
}

export function holding(run,id){
  const raw=run.ownership?.evidence?.get(id);
  if(!raw)return {status:"unknown",evidence:null};
  // Collection may be a manual entry. A redeemed key need not have been
  // activated on this account. Keep all overlaps, even under a positive.
  const status=raw.inSteam?"in_library":raw.inCollection?"in_collection":
    run.owners.get(id)==="unowned"?"not_found":run.owners.get(id);
  return {status,evidence:{...raw}};
}

function consensus(values,allowed){
  const seen=new Set(values.filter(v=>v!==undefined));
  if(seen.size>1)return "conflict";
  const [one]=seen;
  return allowed.includes(one)?one:"unknown";
}

function checked(c){
  try{
    shape(c.conditions,"",gates.join(" "));
    return c.conditions;
  }catch{return {};}
}

export function assessOffer(entry,gameHolding,checks,price,issues){
  const {offer,state}=entry;
  const relation=consensus(checks.map(c=>c.ownership),relations);
  const ownership={game:gameHolding.status,relation};
  const blocked=[],unknown=[...issues];
  const conditions={};
  const records=checks.map(checked);
  for(const gate of gates){
    const value=consensus(records.map(c=>c[gate]),[true,false]);
    conditions[gate]=value===true?"met":value===false?"restricted":value;
    if(value===false)blocked.push(gate);
    if(typeof value!=="boolean")unknown.push(gate+"_"+value);
  }
  if(state!=="active"||offer.state!=="active")blocked.push("inactive");
  if(offer.priceMinor===0)blocked.push("zero_price_review");
  if(relation==="owned"||relation==="unredeemed")blocked.push(relation);
  else if(relation!=="not_owned")unknown.push("ownership_"+relation);
  // A coarse match by UUID cannot establish ownership of this edition,
  // all bundle components, or a permanent license to a subscription.
  if(gameHolding.status!=="not_found")unknown.push("game_"+gameHolding.status);
  if(price.status!=="confirmed")unknown.push("price_"+price.status);
  if(price.basis!=="confirmed")unknown.push(price.basis);
  if(price.checkout.status!=="confirmed")unknown.push("checkout_"+price.checkout.status);
  // Do not assemble eligibility from independently incomplete assertions.
  if(!unknown.length&&!blocked.length&&!checks.some((c,i)=>c.ownership==="not_owned"&&
    checkout(c.cost,offer.priceMinor)&&gates.every(k=>records[i][k]===true)))unknown.push("fragmented_checks");
  const status=blocked.length?"blocked":unknown.length?"unknown":"eligible";
  return {ownership,eligibility:{status,conditions,blocked,unknown},purchaseBlocked:status!=="eligible"};
}
