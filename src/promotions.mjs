// These endpoints use the catalog key only. A failed optional lookup is
// different from a successful lookup with no records in this market.
const named=x=>Number.isSafeInteger(x?.id)&&typeof x.name==="string"&&x.name.trim().length>0;
const label=({id,name})=>({id,name});
const timestamp=s=>typeof s==="string"&&/^\d{4}-\d\d-\d\dT/.test(s)&&Number.isFinite(Date.parse(s));
const https=s=>typeof s==="string"&&URL.canParse(s)&&new URL(s).protocol==="https:";
const price=p=>Number.isFinite(p?.amount)&&p.amount>=0&&typeof p.currency==="string"&&/^[A-Z]{3}$/.test(p.currency);
function requireData(ok){if(!ok)throw Error("Invalid ITAD promotion data");}

export function withinWindow(expiry,hours,now=Date.now()){
  if(expiry==null)return hours===undefined;
  const end=timestamp(expiry)?Date.parse(expiry):NaN;
  return end>now && (hours===undefined||end-now<=hours*3600000);
}
export async function giveaways({offset,limit,expiresWithinHours},api,source,uuid){
  const query=new URLSearchParams({offset,limit,mature:false,expired:false});
  const rows=await api("/giveaways/v1?"+query,undefined,true);
  requireData(Array.isArray(rows)&&rows.length<=limit);
  const now=Date.now(),results=[];
  for(const row of rows){
    requireData(Number.isSafeInteger(row?.id)&&typeof row.title==="string"&&typeof row.isMature==="boolean"&&
      Array.isArray(row.games)&&(row.shop===null||named(row.shop)));
    const {id,title,shop,url,details,publish,expiry,note}=row;
    if(row.isMature||!timestamp(publish)||Date.parse(publish)>now||
      !withinWindow(expiry,expiresWithinHours,now)||!https(url)||!https(details))continue;
    const games=row.games.map(g=>{
      requireData(uuid(g?.id)&&typeof g.title==="string"&&Array.isArray(g.keys)&&g.keys.every(named));
      return {id:g.id.toLowerCase(),title:g.title,drmFree:g.drmFree===true,keys:g.keys.map(label)};
    });
    results.push({id,title,shop:shop&&label(shop),url,details,publish,expiry:expiry??null,
      note:typeof note==="string"?note:null,games});
  }
  return {source,offset,nextOffset:rows.length===limit?offset+limit:null,results};
}

async function batch(api,path,country,ids,field,project){
  const found=new Map(ids.map(id=>[id,[]]));
  if(!found.size)return found;
  try{
    const rows=await api(path+"?country="+country,ids);
    requireData(Array.isArray(rows));
    const seen=new Set();
    for(const row of rows){
      const id=row.id.toLowerCase();
      requireData(found.has(id)&&!seen.has(id)&&Array.isArray(row[field]));
      seen.add(id);
      found.set(id,row[field].map(project));
    }
    return found;
  }catch{return null;}
}

export async function subscriptions(api,country,id){
  const data=await batch(api,"/games/subs/v1",country,[id],"subs",s=>{
    requireData(named(s)&&(s.leaving===null||timestamp(s.leaving)));
    return {...label(s),leaving:s.leaving};
  });
  return data?.get(id).filter(s=>withinWindow(s.leaving))??null;
}
export async function storeLows(api,country,ids,shops){
  const data=await batch(api,"/games/storelow/v2",country,ids,"lows",low=>{
    requireData(named(low?.shop)&&price(low.price)&&Number.isInteger(low.cut)&&low.cut>=0&&low.cut<=100&&timestamp(low.timestamp));
    const {amount,currency}=low.price;
    return {shop:label(low.shop),price:{amount,currency},cut:low.cut,timestamp:low.timestamp};
  });
  if(data&&shops)for(const [id,lows] of data)data.set(id,lows.filter(x=>matchesName(shops,x.shop.name)));
  return data;
}

const normalize=name=>name.normalize("NFKC").trim().toLowerCase();
const matchesName=(names,value)=>typeof value==="string"&&names.some(n=>normalize(n)===normalize(value));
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
export function validateOffers(a){
  for(const values of [a.shops,a.drm]){
    if(values!==undefined&&!(Array.isArray(values)&&values.length>0&&values.length<=10&&
      values.every(s=>typeof s==="string"&&s.length<=64&&normalize(s))))throw Error("Invalid arguments");
  }
  const h=a.expiresWithinHours;
  if(h!==undefined&&!(Number.isInteger(h)&&h>=1&&h<=expiresWithinHours.maximum))throw Error("Invalid arguments");
}
