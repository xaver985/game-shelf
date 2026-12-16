import {existsSync} from "node:fs";
import {spawnSync} from "node:child_process";

// Keep the v1.0 local workflow. Never forward a dry run to a remote migration.
const args=process.argv.slice(2);
let command;
if(existsSync(".env.deploy"))command=[process.execPath,"scripts/deploy.mjs",...args];
else if(args.length===1&&args[0]==="--dry-run")command=["wrangler","deploy","--dry-run"];
else if(args.length===0)command=["npm","run","deploy:button"];
else throw Error("Unexpected deployment arguments");
const result=spawnSync(command[0],command.slice(1),{stdio:"inherit"});
if(result.error)throw result.error;
process.exitCode=result.status??1;
