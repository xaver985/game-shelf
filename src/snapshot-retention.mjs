import {timestamp} from "./values.mjs";

const calendar=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",
  year:"numeric",month:"2-digit",day:"2-digit"});
const days=30;
const dayTime=date=>timestamp(date+"T00:00:00Z");

export function calendarDay(date){
  return typeof date==="string"&&date.length===10&&!date.startsWith("0000")&&Number.isFinite(dayTime(date));
}

export function retentionWindow(ms){
  if(!Number.isSafeInteger(ms)||ms<0||ms>8640000000000000)return null;
  return windowForDay(calendar.format(ms));
}

export function windowForDay(today){
  if(!calendarDay(today))return null;
  // Step through calendar labels in UTC, never subtract hours from the instant.
  const first=new Date(dayTime(today));
  first.setUTCDate(first.getUTCDate()-(days-1));
  return {first:first.toISOString().slice(0,10),today};
}

export function age(date,{first,today}){
  if(!calendarDay(date))return "invalid";
  return date<first?"expired":date>today?"future":"retained";
}

// Opt in only from the trusted history service. The v1 compatibility
// primitives also support archived fixtures with no system clock.
export const retained=Symbol("retained history");
export const withinWindow=column=>
  ` AND julianday(date('now','+8 hours'))-julianday(${column}) BETWEEN 0 AND ${days-1}`;
