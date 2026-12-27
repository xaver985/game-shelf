import {existsSync,readFileSync,writeFileSync,unlinkSync} from "node:fs";
import {parseEnv} from "node:util";
import {staticDeployment} from "./history-crons.mjs";
import {spawnSync} from "node:child_process";
import {deploymentMode, usage} from "./deploy-args.mjs";

function execute(command, ...args) {
  const result = spawnSync(command, args, {stdio:"inherit"});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error("Command failed: "+command);
}

const mode = deploymentMode(process.argv.slice(2));
const dryArgs = mode === "dry" ? ["--dry-run"] : [];
if (mode === "help") {
  console.log(usage);
} else if (existsSync(".env.history")) {
  if (existsSync(".env.deploy")) throw Error("Choose one deployment configuration");
  const read=file=>readFileSync(file,"utf8");
  staticDeployment(parseEnv(read(".env.history")),read,(action,args)=>{
    if(action==="write")return writeFileSync(...args,{mode:0o600,flag:"wx"});
    if(action==="remove")return unlinkSync(...args);
    execute(action,...args);
  },mode==="dry");
} else if (process.env.npm_lifecycle_event !== "deploy:button" && existsSync(".env.deploy")) {
  execute(process.execPath, "scripts/deploy.mjs", ...dryArgs);
} else {
  if (mode === "deploy") execute("wrangler", "d1", "migrations", "apply", "DB", "--remote");
  execute("wrangler", "deploy", ...dryArgs);
}
