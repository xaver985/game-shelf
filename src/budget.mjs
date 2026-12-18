// Only the cheapest qualifying offer in the selected currency enters each plan.
export const strategies={
  count:"Cheapest first to maximize count.",
  discount:"Largest percentage discount first.",
  low:"At or near the regional historical low first.",
  expiry:"Earliest known deadline first."
};
export function moneyUnits(currency) {
  const digits=new Intl.NumberFormat("en",{style:"currency",currency}).resolvedOptions().maximumFractionDigits;
  const scale=10**digits;
  return {
    units(amount) {
      const n=Math.round(amount*scale);
      return Number.isFinite(amount)&&amount>=0&&Number.isSafeInteger(n)&&n/scale===amount?n:null;
    },
    display:n=>n/scale
  };
}

// Sort before applying the remaining budget. A smaller budget on a follow-up
// request must not move already inspected rows across the cursor.
export function budgetWindow(rows,a,size) {
  const {units}=moneyUnits(a.currency),cap=units(a.budget);
  const rank=d=>{
    switch(a.strategy){
      case "discount":return -d.cut;
      case "low":return ["at_low","near_low","above_low","unknown"].indexOf(d.signal);
      case "expiry":return d.expiry?Date.parse(d.expiry):Infinity;
      default:return d.amount;
    }
  };
  const ordered=rows.map(row=>({row,offer:row.offers[0]}))
    .sort((x,y)=>rank(x.offer)-rank(y.offer)||x.offer.amount-y.offer.amount);
  const games=[];
  let next=null;
  for(let i=a.offset;i<ordered.length;i++){
    const {row,offer}=ordered[i],cost=units(offer.amount);
    if(offer.currency!==a.currency||cost===null||cost>cap)continue;
    if(games.length===size){next=i;break;}
    games.push(row);
  }
  return {games,next,more:remaining=>next!==null&&ordered.slice(next).some(({offer})=>{
    const cost=units(offer.amount);
    return offer.currency===a.currency&&cost!==null&&cost<=units(remaining);
  })};
}
export function pickGames(rows,a) {
  const {units,display}=moneyUnits(a.currency);
  const cap=units(a.budget), games=[];
  let left=cap;
  for(const g of rows){
    if(games.length>=a.maxGames)break;
    const cost=units(g.offers[0].amount);
    if(cost===null||cost>left)continue;
    games.push(g);
    left-=cost;
  }
  const strategy=a.strategy??"count";
  return {games,currency:a.currency,budget:a.budget,total:display(cap-left),remaining:display(left),
    strategy,description:strategies[strategy]+" Check shop and voucher terms."};
}
