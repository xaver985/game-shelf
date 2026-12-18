import {signalRank} from "./values.mjs";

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
      case "low":return signalRank(d);
      case "expiry":return d.expiry?Date.parse(d.expiry):Infinity;
      default:return d.amount;
    }
  };
  const ordered=rows.map(row=>{
    const offer=row.offers[0];
    return {row,rank:rank(offer),cost:offer.currency===a.currency?units(offer.amount):null};
  }).sort((x,y)=>x.rank-y.rank||x.cost-y.cost);
  const games=[];
  let next=null,cheapestNext=Infinity,priceMatches=0;
  for(const [i,{row,cost}] of ordered.entries()){
    if(cost===null||cost>cap)continue;
    priceMatches++;
    if(i<a.offset)continue;
    if(games.length<size)games.push(row);
    else{
      next??=i;
      cheapestNext=Math.min(cheapestNext,cost);
    }
  }
  return {games,next,priceMatches,more:remaining=>cheapestNext<=units(remaining)};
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
