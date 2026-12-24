import {money,normalize,timestamp,uuid,validCut} from "./values.mjs";

const named=x=>Number.isSafeInteger(x?.id)&&typeof x.name==="string"&&x.name.trim().length>0;
const label=({id,name})=>({id,name});
const https=s=>typeof s==="string"&&URL.canParse(s)&&new URL(s).protocol==="https:";

export function withinWindow(expiry,hours,now=Date.now()){
  if(expiry==null)return hours===undefined;
  const end=timestamp(expiry);
  return end>now && (hours===undefined||end-now<=hours*3600000);
}

const giveawayGame=g=>uuid(g?.id)&&typeof g.title==="string"&&Array.isArray(g.keys)&&g.keys.every(named);
export async function giveaways({offset,limit,expiresWithinHours},api,source){
  const query=new URLSearchParams({offset,limit,mature:false,expired:false});
  const rows=await api("/giveaways/v1?"+query,undefined,true);
  if(!Array.isArray(rows)||rows.length>limit)throw Error("Invalid ITAD promotion data");
  const now=Date.now(),results=[];
  let invalidCount=0;
  for(const row of rows){
    const {id,title,shop,url,details,publish,expiry,note}=row??{};
    const start=timestamp(publish);
    if(!Number.isSafeInteger(id)||typeof title!=="string"||typeof row.isMature!=="boolean"||
      !Array.isArray(row.games)||!row.games.every(giveawayGame)||(shop!==null&&!named(shop))||
      !Number.isFinite(start)||(expiry!=null&&!Number.isFinite(timestamp(expiry)))||!https(url)||!https(details)){
      invalidCount++;
      continue;
    }
    if(row.isMature||start>now||!withinWindow(expiry,expiresWithinHours,now))continue;
    const games=row.games.map(g=>({id:g.id.toLowerCase(),title:g.title,drmFree:g.drmFree===true,keys:g.keys.map(label)}));
    results.push({id,title,shop:shop&&label(shop),url,details,publish,expiry:expiry??null,
      note:typeof note==="string"?note:null,games});
  }
  return {source,offset,nextOffset:rows.length===limit?offset+limit:null,invalidCount,results};
}

// An omitted ID in a successful batch has no records. An invalid record
// affects only its own ID, unless the provider omitted the ID itself.
async function batch(api,path,country,ids,field,project){
  const found=new Map(ids.map(id=>[id,[]])),invalid=new Set(),seen=new Set();
  if(!ids.length)return ()=>null;
  const rows=await api(path+"?country="+country,ids,false,{optional:true,timeout:5000}).catch(()=>null);
  if(!Array.isArray(rows))return ()=>null;
  let unidentified=false;
  for(const row of rows){
    if(!uuid(row?.id)){unidentified=true;continue;}
    const id=row.id.toLowerCase();
    if(!found.has(id))continue;
    if(seen.has(id)||!Array.isArray(row[field])){invalid.add(id);continue;}
    seen.add(id);
    for(const item of row[field]){
      const value=project(item);
      if(value)found.get(id).push(value);
      else invalid.add(id);
    }
  }
  return id=>{
    const records=found.get(id),incomplete=unidentified||invalid.has(id);
    if(!records||incomplete&&!records.length)return null;
    return {records,incomplete};
  };
}

export async function subscriptions(api,country,id){
  const get=await batch(api,"/games/subs/v1",country,[id],"subs",s=>{
    if(named(s)&&(s.leaving===null||Number.isFinite(timestamp(s.leaving))))return {...label(s),leaving:s.leaving};
  });
  return get(id);
}
export async function storeLows(api,country,ids,shops){
  const get=await batch(api,"/games/storelow/v2",country,ids,"lows",low=>{
    if(!named(low?.shop)||!money(low.price)||!validCut(low.cut)||!Number.isFinite(timestamp(low.timestamp)))return;
    const {amount,currency}=low.price;
    return {shop:label(low.shop),price:{amount,currency},cut:low.cut,timestamp:low.timestamp};
  });
  return id=>{
    const data=get(id);
    if(!data)return {storeLows:null};
    const storeLows=shops?data.records.filter(x=>matchesName(shops,x.shop.name)):data.records;
    return {storeLows,...(data.incomplete?{storeLowsIncomplete:true}:{})};
  };
}

// Filter arrays are request-local. Keep the sorted arrays serializable for
// cache keys and continuations and reuse their sets throughout the request.
const sets=new WeakMap();
function matchesName(names,value){
  if(typeof value!=="string")return false;
  if(!sets.has(names))sets.set(names,new Set(names.map(normalize)));
  return sets.get(names).has(normalize(value));
}
export function matchesOffer(deal,a,now=Date.now()){
  return (!a.shops||matchesName(a.shops,deal.shop?.name))&&
    (!a.drm||Array.isArray(deal.drm)&&deal.drm.some(d=>matchesName(a.drm,d?.name)))&&
    (a.expiresWithinHours===undefined||withinWindow(deal.expiry,a.expiresWithinHours,now));
}
const names={type:"array",minItems:1,maxItems:10,items:{type:"string",minLength:1,maxLength:64}};
export const expiresWithinHours={type:"integer",minimum:1,maximum:8760,description:"Only future, known deadlines within this many hours."};
export const offerSchema={
  shops:{...names,description:"Match any seller by exact name, ignoring case."},
  drm:{...names,description:"Match any activation platform by exact name, e.g. Steam. This is independent of the seller."},
  expiresWithinHours
};
export function normalizeOffers(a){
  const options={...a};
  for(const key of ["shops","drm"]){
    const values=a[key];
    if(values===undefined)continue;
    if(!Array.isArray(values)||!values.length||values.length>10||
      !values.every(s=>typeof s==="string"&&s.length<=64))throw Error("Invalid arguments");
    const unique=new Set(values.map(normalize));
    if(unique.has(""))throw Error("Invalid arguments");
    options[key]=[...unique].sort();
    sets.set(options[key],unique);
  }
  const h=a.expiresWithinHours;
  if(h!==undefined&&!(Number.isInteger(h)&&h>=1&&h<=expiresWithinHours.maximum))throw Error("Invalid arguments");
  return options;
}
