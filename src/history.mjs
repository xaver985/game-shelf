const day = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0,10);
const rounded = n => Math.round(n*100)/100;

// ITAD logs changes, not daily observations. Compare consecutive prices only
// within a single shop. A withdrawal or currency change breaks that chain.
export function summarizeHistory(rows,days,now) {
  if (!Array.isArray(rows)) throw Error("Invalid history");
  const since=now-days*day, previous=new Map(), groups=new Map();
  const events=[];
  let ignored=0;
  for (const r of rows) {
    const at=typeof r?.timestamp==="string"?Date.parse(r.timestamp):NaN;
    if (!Number.isFinite(at) || !Number.isSafeInteger(r.shop?.id)) {ignored++;continue;}
    if (at>=since && at<=now) events.push({at,shop:r.shop.id,deal:r.deal});
  }
  events.sort((a,b)=>a.at-b.at);
  for (const {at,shop,deal} of events) {
    const last=previous.get(shop);
    previous.delete(shop);
    if (deal===null) continue;
    const {amount,currency}=deal?.price??{};
    if (!Number.isFinite(amount) || amount<0 || typeof currency!=="string" || !/^[A-Z]{3}$/.test(currency)) {
      ignored++;
      continue;
    }
    previous.set(shop,{amount,currency});
    const date=isoDay(at), month=date.slice(0,7);
    if (!groups.has(currency)) groups.set(currency,{
      currency,low:amount,high:amount,observations:0,shops:new Set(),months:new Map(),drops:new Set()
    });
    const g=groups.get(currency);
    g.shops.add(shop);
    g.observations++;
    g.low=Math.min(g.low,amount);
    g.high=Math.max(g.high,amount);
    const point=g.months.get(month)??{month,low:amount,high:amount,priceDrops:0};
    point.low=Math.min(point.low,amount);
    point.high=Math.max(point.high,amount);
    if (last?.currency===currency && amount<last.amount) {
      point.priceDrops++;
      g.drops.add(date);
    }
    g.months.set(month,point);
  }
  return {since:new Date(since).toISOString(),until:new Date(now).toISOString(),days,ignored,
    basis:"Monthly observed price ranges and same-shop decreases. Drop days use UTC and count each date once per currency.",
    currencies:[...groups.values()].map(g=>{
      const monthly=[...g.months.values()], dates=[...g.drops];
      const first=monthly[0].low,latest=monthly.at(-1).low;
      return {currency:g.currency,observations:g.observations,shops:g.shops.size,low:g.low,high:g.high,
        monthly,lowTrend:monthly.length<2?"unknown":latest<first?"down":latest>first?"up":"flat",
        dropDays:dates.length,priceDrops:monthly.reduce((n,x)=>n+x.priceDrops,0),
        dropDaysPer30:rounded(dates.length*30/days),lastDrop:dates.at(-1)??null,
        meanDaysBetweenDrops:dates.length<2?null:rounded((Date.parse(dates.at(-1))-Date.parse(dates[0]))/day/(dates.length-1))};
    })};
}

export async function history(id,{country,days=90,shopId},api) {
  const now=Date.now();
  // ITAD expects UTC timestamps at second precision. Its "since" is exclusive,
  // so request the preceding instant and apply the exact inclusive cutoff below.
  const since=new Date(now-days*day-1).toISOString().slice(0,19)+"Z";
  const params=new URLSearchParams({id,country,since});
  if (shopId!==undefined) params.set("shops",String(shopId));
  const rows=await api("/games/history/v2?"+params,undefined,true);
  return {id,country,shopId:shopId??null,...summarizeHistory(rows,days,now)};
}
