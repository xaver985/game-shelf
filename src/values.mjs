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

// Normalize the two legacy HTTP-date forms before checking the calendar
// and weekday. Date.parse alone accepts local times, fractions and rolled dates.
function httpDate(value,now){
  const legacy=/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d\d)-(\w{3})-(\d\d) (\d\d:\d\d:\d\d) GMT$/.exec(value);
  if(legacy){
    const [,day,d,month,yy,time]=legacy;
    // RFC 9110 interprets dates over 50 years ahead as the previous century.
    const cutoff=new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear()+50);
    const end=cutoff.getUTCFullYear(),year=end-(end-Number(yy))%100;
    value=day.slice(0,3)+", "+d+" "+month+" "+year+" "+time+" GMT";
    if(Date.parse(value)>cutoff)return NaN;
  }
  const asctime=/^(\w{3}) (\w{3}) ( \d|[1-3]\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value);
  if(asctime){
    const [,day,month,d,time,year]=asctime;
    value=day+", "+d.replace(" ","0")+" "+month+" "+year+" "+time+" GMT";
  }
  if(value.length!==29)return NaN; // IMF-fixdate has a four-digit year.
  const date=new Date(value);
  return date.toUTCString()===value?date.getTime():NaN;
}

// Parse once per consumer. Display/diagnostic limits do not authorize a retry.
const hintLimit=86400;
function retryDelayMs(response,now){
  const value=response.headers?.get?.("Retry-After")?.trim();
  if(!value)return;
  if(/^\d+$/.test(value))return Number(value)*1000;
  const date=httpDate(value,now);
  if(date>now)return date-now;
}

export function retryAfter(response,now=Date.now()){
  const delay=retryDelayMs(response,now);
  if(delay!==undefined)return Math.min(Math.ceil(delay/1000),hintLimit);
}

// Keep whole-second rounding for existing short waits. Longer HTTP dates
// already identify an exact instant. The host checks calendar range before use.
export function retryDeadline(response,now){
  const delay=retryDelayMs(response,now);
  if(delay>0)return now+(delay>hintLimit*1000?delay:Math.ceil(delay/1000)*1000);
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
