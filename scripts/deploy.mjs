import {historyPlan} from "./history-crons.mjs";
import {deploymentMode, usage} from "./deploy-args.mjs";
import {spawnSync} from "node:child_process";
import {existsSync,readFileSync} from "node:fs";
import {parseEnv} from "node:util";
import {pathToFileURL} from "node:url";

export function deploy(config,invoke,dry=false){
  const need=(key,re)=>{
    const value=config[key];
    if(!value||!re.test(value)||value.includes("replace-with"))throw Error("Check "+key);
    return value;
  };
  const name=need("WORKER_NAME",/^[a-z][a-z0-9-]{1,61}$/);
  const host=need("HOSTNAME_FQDN",/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/);
  if(host.endsWith(".workers.dev")||host.endsWith(".example.org"))throw Error("Use your custom domain");
  const team=need("ACCESS_TEAM_DOMAIN",/^[a-z0-9-]+\.cloudflareaccess\.com$/);
  const aud=need("ACCESS_AUD",/^[a-f0-9]{64}$/);
  const database_id=need("D1_ID",/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  const origin="https://"+host;
  const history=historyPlan(name,config);
  const settings={name,main:"src/worker.mjs",compatibility_date:"2025-10-01",
    workers_dev:false,preview_urls:false,observability:{enabled:false},
    routes:[{pattern:host,custom_domain:true}],
    vars:{ACCESS_TEAM_DOMAIN:team,ACCESS_AUD:aud,PUBLIC_ORIGIN:origin},
    d1_databases:[{binding:"DB",database_id,database_name:need("D1_NAME",/^[a-zA-Z0-9_-]+$/)}]};
  Object.assign(settings.vars,history.vars);
  if(history.triggers)settings.triggers=history.triggers;
  if(!dry&&config.CONFIRM_WORKER!==name)throw Error("Confirm deployment target in CONFIRM_WORKER");
  const file=".gameshelf.deploy.json";
  const wrangler=(...args)=>invoke("wrangler",[...args,"--config",file]);
  invoke("write",[file,JSON.stringify(settings)]);
  try{
    wrangler("deploy","--dry-run");
    if(dry)return;
    const secrets=JSON.parse(wrangler("secret","list","--format","json"));
    if(!secrets.some(s=>s.name==="VAULT_KEY"))throw Error("Provision VAULT_KEY first");
    wrangler("d1","execute","DB","--remote","--file","schema.sql","--yes");
    wrangler("deploy");
    invoke(process.execPath,["scripts/probe.mjs",origin]);
  }finally{invoke("remove",[file]);}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const mode=deploymentMode(process.argv.slice(2));
  if(mode==="help"){
    console.log(usage);
    process.exit(0);
  }
  const {writeFileSync,unlinkSync}=await import("node:fs");
  if(existsSync(".env.history"))throw Error("Choose one deployment configuration");
  const input=parseEnv(readFileSync(".env.deploy","utf8"));
  deploy(input,(cmd,args)=>{
    if(cmd==="write")return writeFileSync(...args,{mode:0o600,flag:"wx"});
    if(cmd==="remove")return unlinkSync(...args);
    const capture=args[0]==="secret";
    const r=spawnSync(cmd,args,{stdio:capture?["ignore","pipe","inherit"]:"inherit",encoding:"utf8"});
    if(r.error)throw r.error;
    if(r.status!==0)throw Error("Failed: "+cmd+" "+args[0]);
    return r.stdout;
  },mode==="dry");
}
