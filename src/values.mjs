// Shared validation for ITAD responses. Never infer a date in the host timezone.
export function check(ok,message="Invalid arguments"){if(!ok)throw Error(message);}
export const uuid=x=>typeof x==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x);
export const money=m=>Number.isFinite(m?.amount)&&m.amount>=0&&typeof m.currency==="string"&&/^[A-Z]{3}$/.test(m.currency);
export const validCut=n=>Number.isInteger(n)&&n>=0&&n<=100;
export const normalize=s=>s.normalize("NFKC").trim().toLowerCase();
const signals=["at_low","near_low","above_low","unknown"];
export const signalRank=d=>signals.indexOf(d.signal);

export function timestamp(s){
  if(typeof s!=="string"||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(s))return NaN;
  const ms=Date.parse(s);
  // Date.parse rolls e.g. February 30 into March. Check the original local day.
  if(Number(s.slice(8,10))>28&&new Date(s.slice(0,10)+"T00:00:00Z").getUTCDate()!==Number(s.slice(8,10)))return NaN;
  return ms;
}

export class ProviderError extends Error {
  constructor(message,route,status){
    super(message);
    this.route=route;
    this.status=status;
  }
}
export class InvalidGameInfo extends ProviderError {
  constructor(){super("Invalid game information","/games/info/v2");}
}
