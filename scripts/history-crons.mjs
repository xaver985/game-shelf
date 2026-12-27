// Pure renderers. A Wrangler cron array replaces the entire remote list.
// Never infer an empty inventory from an absent option or an old mode.
const slot="45 0 * * *";
export function historyPlan(target,config){
  const {HISTORY_MODE:mode,HISTORY_CRON_WORKER:owner,HISTORY_OTHER_CRONS:inventory}=config;
  if(mode!==undefined&&!["daily","off","read"].includes(mode))throw Error("Check HISTORY_MODE");
  const vars=mode?{HISTORY_MODE:mode}:{};
  if(inventory===undefined&&owner===undefined)return {vars};
  if(!target||owner!==target||!mode||!inventory)throw Error("Confirm HISTORY_CRON_WORKER, HISTORY_MODE and HISTORY_OTHER_CRONS");
  let other;
  try{other=JSON.parse(inventory);}catch{}
  // The operator reserves the daily expression for GameShelf and supplies
  // *only* verified unrelated schedules. Don't decide semantic equivalence
  // for arbitrary cron expressions or silently drop invalid inventory.
  if(!Array.isArray(other)||other.some(v=>typeof v!=="string"||v.trim()!==v||
    v.split(/ +/).length!==5||!/^[a-zA-Z0-9*,?/# -]+$/.test(v)||v.replace(/ +/g," ")===slot)||
    new Set(other.map(v=>v.replace(/ +/g," "))).size!==other.length)
    throw Error("Review HISTORY_OTHER_CRONS. Supply each unrelated schedule once and resolve any slot collision.");
  const crons=[...other];
  if(mode==="daily"){
    crons.push(slot);
    vars.HISTORY_RETRY="bounded";
  }
  return {vars,triggers:{crons}};
}

export function staticHistory(source,plan){
  // This path owns two explicit insertion points in the supplied templates.
  // Refuse custom trigger definitions instead of trying to merge arbitrary TOML.
  const text=source.replaceAll("\r\n","\n");
  const vars="# GameShelf history settings (managed by dispatch)";
  const timers="# GameShelf trigger list (managed by dispatch)";
  const names=[...text.matchAll(/^name\s*=\s*"([^"]+)"\s*(?:#.*)?$/gm)];
  const active=text.split("\n").filter(s=>!s.trimStart().startsWith("#")).join("\n");
  if(names.length!==1||text.split(vars).length!==2||text.split(timers).length!==2||
    !text.includes("[vars]\n"+vars+"\n")||!text.trimEnd().endsWith("\n"+timers)||
    /\b(?:triggers|crons|HISTORY_MODE|HISTORY_RETRY)\b/i.test(active))
    throw Error("Use a clean managed template. Reconcile existing schedules and settings first.");
  const {vars:values,triggers}=historyPlan(names[0][1],plan);
  if(!triggers)throw Error("Missing reviewed schedule inventory");
  const settings=Object.entries(values).map(([key,value])=>key+" = "+JSON.stringify(value)).join("\n");
  return text.replace(vars,settings).replace(timers,"[triggers]\ncrons = "+JSON.stringify(triggers.crons));
}

// A static deployment always passes the exact same rendered config to
// migration and deploy. Nothing is written by this module.
export function staticDeployment(plan,read,invoke,dry){
  const template=plan.HISTORY_TEMPLATE;
  if(!["wrangler.toml","wrangler.access.toml"].includes(template))throw Error("Check HISTORY_TEMPLATE");
  const file=".gameshelf.history.toml";
  const rendered=staticHistory(read(template),plan);
  invoke("write",[file,rendered]);
  try{
    const args=["--config",file];
    if(!dry)invoke("wrangler",["d1","migrations","apply","DB","--remote",...args]);
    invoke("wrangler",["deploy",...dry?["--dry-run"]:[],...args]);
  }finally{invoke("remove",[file]);}
}
