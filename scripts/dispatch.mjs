import {existsSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {deploymentMode, usage} from "./deploy-args.mjs";

function execute(command, ...args) {
  const result = spawnSync(command, args, {stdio:"inherit"});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const mode = deploymentMode(process.argv.slice(2));
const dryArgs = mode === "dry" ? ["--dry-run"] : [];
if (mode === "help") {
  console.log(usage);
} else if (process.env.npm_lifecycle_event !== "deploy:button" && existsSync(".env.deploy")) {
  execute(process.execPath, "scripts/deploy.mjs", ...dryArgs);
} else {
  if (mode === "deploy") execute("wrangler", "d1", "migrations", "apply", "DB", "--remote");
  execute("wrangler", "deploy", ...dryArgs);
}
