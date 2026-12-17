// At most one cheapest qualifying offer per game and currency enters the
// selection. Buying in ascending price order maximizes count for this budget.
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

export function affordable(rows,a) {
  const {units}=moneyUnits(a.currency);
  const cap=units(a.budget);
  return rows.filter(g=>{
    const cost=units(g.offers[0].amount);
    return g.offers[0].currency===a.currency && cost!==null && cost<=cap;
  }).sort((a,b)=>a.offers[0].amount-b.offers[0].amount);
}

export function pickGames(rows,a) {
  const {units,display}=moneyUnits(a.currency);
  const cap=units(a.budget), games=[];
  let left=cap;
  for(const g of rows){
    const cost=units(g.offers[0].amount);
    if(cost===null||cost>left||games.length>=a.maxGames)break;
    games.push(g);
    left-=cost;
  }
  return {games,currency:a.currency,budget:a.budget,total:display(cap-left),remaining:display(left),
    strategy:"Most games within budget, cheapest first. Ties use wishlist rank. Check shop and voucher terms."};
}
