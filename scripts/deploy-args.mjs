// Validate before reading a target, writing a file or spawning Wrangler.
export function deploymentMode(args, env = process.env) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return "help";
  if (args.length === 1 && args[0] === "--dry-run") return "dry";
  if (args.length || env.npm_config_dryrun !== undefined)
    throw Error("Unexpected deployment arguments. Use --dry-run or --help.");
  // npm also consumes --dry-run when the argument separator was omitted.
  return env.npm_config_dry_run === "true" ? "dry" : "deploy";
}

export const usage = "Usage: npm run deploy [-- --dry-run | --help]";
