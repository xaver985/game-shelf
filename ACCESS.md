# Single-owner Cloudflare Access deployment

[New installation with Deploy to Cloudflare](DEPLOY.md) · [中文](DEPLOY.zh-CN.md)

## Before installing or upgrading 1.5.3

Read [release and recovery](docs/history-release.md) or [中文版](docs/history-release.zh-CN.md). Keep the original key and verify the exact target and current Cron settings. Stop on any invalid revision sequence. The existing deploy commands can change remote data. Run the local copy rehearsal separately. Check the default 15 tools. Optional `HISTORY_MODE=read` enables 18 after Access. Only `daily` accepts scheduled events. A mode alone never installs a trigger. To manage the slot without manual dashboard changes, follow the [inventory procedure](docs/history-release.md#manage-cron-during-deployment). Verify the exact Worker name and include all unrelated schedules for both enable and withdrawal.

## Manual alternative

1. Create a self-hosted Access application covering the entire custom hostname. Allow ONLY your own verified email. Everyone authorized uses the same vault. Do not enable bypass, wildcard domain access or shared service tokens.
2. Enable Managed OAuth with dynamic registration. Allow the exact ChatGPT callback shown in the connector UI. See [Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) and [OpenAI](https://developers.openai.com/apps-sdk/build/auth/).
3. Create a dedicated D1 database and apply schema.sql. Copy wrangler.access.example.toml to wrangler.access.toml, set your hostname (HTTPS origin without trailing slash), team domain, application AUD and database UUID. Use a separate Worker name. Configure VAULT_KEY as a Worker secret containing 32 random bytes encoded in standard base64. Store a secure backup. Never rotate this key without migrating the data.
4. For unmanaged schedules, deploy with wrangler deploy -c wrangler.access.toml. For deployment-managed Cron, use npm run deploy with .env.history targeting wrangler.access.toml instead. Then bind the custom domain and keep workers.dev and preview URLs disabled. Confirm anonymous access is rejected before entering credentials. Do not enable request URL logging.
5. Visit /setup after authenticating. Enter your own credentials. Register a dedicated ITAD app with the exact /itad/callback URL shown. Save, then connect ITAD from that browser. The Worker requests wait_read and coll_read, not write access. Refresh is on demand. Repeat login if authorization is revoked.
6. Use https://YOUR-HOST/mcp in an OAuth MCP client. Sign in as the owner. Confirm tools/list and try steam_prices with appIds [620]. Browser requests with an Origin header to /mcp are rejected. ChatGPT authorization and the ITAD grant are independent.

Configuration and ITAD credentials are encrypted with AES-GCM in D1. Database and Worker administrators must be trusted. To disconnect, revoke credentials with the providers, remove client access in Access, and clear the dedicated database. No external developer needs your credentials.

The owner can run a read-only connection check from /setup. It reports only service status. To test unauthenticated discovery, run node scripts/probe.mjs https://YOUR-HOST locally. Keep your private hostname out of public Actions logs. The offline suite does not need a domain.

Requests must match PUBLIC_ORIGIN and the Access application audience. The Worker prefers the runtime-provided ctx.access.aud. When unavailable, it checks the signed assertion or browser session JWT against the team keys. Never allow additional users on this single-owner application. Failure codes identify the verification stage only.

## Repeatable deployment

Complete steps 1 and 2 first. Use Node 22.13+ on Linux or macOS and authenticated Wrangler 4 on PATH. In the correct account create a dedicated Worker, disable workers.dev and preview URLs, create an empty D1 database and set VAULT_KEY as in step 3. Back it up separately. A new key cannot decrypt an existing vault. Use a dedicated hostname covered by the owner-only Access policy.

Copy deploy.example.env to .env.deploy and fill in the Worker name, hostname (no scheme), team domain, application audience, D1 name and UUID. Do not put tokens or keys in this file. Do not mix .env.deploy with the private .env.history used by static templates. Run `npm run deploy -- --dry-run` to check the bundle. Use `npm run deploy -- --help` for usage. Pass flags after the separator so npm forwards them. The deployment scripts reject unknown flags and combinations before running Wrangler. Check the target with `wrangler whoami` and verify your Access policy manually. Set CONFIRM_WORKER to the exact same dedicated name.

Run `npm run deploy` from the repository root. It checks the bundle and secret name, applies schema.sql remotely, deploys the Worker and custom domain, and probes anonymous endpoints. This replaces the named Worker. It cannot verify the secret value or who is allowed by Access. A failed post-deploy probe does not roll back the deployment. Confirm Access and DNS before retrying the probe with `node scripts/probe.mjs https://games.example.org` using your origin. Then follow step 5. Keep backups of the previous Worker and D1 before upgrades.

CI builds an archive of the tracked tree with no commit history. Check files and licenses before redistributing. Never publish the private development history or deployment logs.
