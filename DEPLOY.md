# Mobile installation

[中文](DEPLOY.zh-CN.md) · [Manual deployment and upgrades](ACCESS.md)

For new installations, use a Cloudflare-managed domain, a GitHub or GitLab account and a password manager. For upgrades, keep the existing D1 and VAULT_KEY and skip the button.

**1.5.2** serves 15 tools from this template. On an approved managed site, `HISTORY_MODE=read` enables 18 tools after Access. Only `daily` also accepts scheduled collection. The template defaults to no Cron Trigger. To manage the slot during deployment, verify the target and every other schedule before using the [inventory example](history.example.env) privately. A mode change alone cannot withdraw a trigger. The button uses the public repository, so check its revision before installation. See [preflight and rollback](docs/history-release.md).

![Installation overview](docs/setup-en.svg)

## 1. Protect the hostname

In Cloudflare Zero Trust, add a self-hosted Access application covering an unused hostname such as `games.example.org`. Leave the path empty. Allow only your verified email and remove broader allow or bypass rules. Everyone admitted shares one vault.

In Advanced settings enable Managed OAuth and dynamic client registration. Add the exact redirect URI shown by your MCP client. Save the application and note its AUD and your Zero Trust team domain.

## 2. Provision the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

Connect your Git provider, create a dedicated repository and Worker, and select a new D1 database. Keep the binding name `DB`. Confirm the deploy command is `npm run deploy`. Replace plain `wrangler deploy` if necessary so migrations run first.

| Field | Value |
| --- | --- |
| PUBLIC_ORIGIN | HTTPS origin without trailing slash, e.g. `https://games.example.org` |
| ACCESS_TEAM_DOMAIN | Team domain without scheme, e.g. `my-team.cloudflareaccess.com` |
| ACCESS_AUD | Application Audience tag from step 1 |
| VAULT_KEY | Generate 64 random letters and digits in a password manager. Back it up separately and enter it as a Secret. |

If the secret prompt is absent, add VAULT_KEY under Worker Settings → Variables and Secrets as a Secret and redeploy. Keep secrets out of Git. Enter Steam and ITAD credentials only in the protected setup form.

## 3. Attach and check the domain

In your Worker open Settings → Domains & Routes → Add → Custom Domain. Enter the hostname from step 1. Leave workers.dev and previews disabled. Open `/setup` in a private window. Expect an Access login or rejection. If an anonymous visitor sees the setup form, fix Access before continuing.

## 4. Connect accounts

Sign in and open `/setup`. Check the Access, D1 and key status. Register a personal [ITAD app](https://isthereanydeal.com/apps/) using the full `/itad/callback` URL shown on the page. This redirect is separate from the MCP client redirect in step 1.

Enter your 17-digit Steam ID, [Steam API key](https://steamcommunity.com/dev/apikey) and three ITAD fields. Save, authorize ITAD and check the connections. A public Steam wishlist is required for wishlist reads. Add the full `/mcp` URL to your client.

## Troubleshooting

- For 401 responses check your email policy, team domain, AUD and exact origin.
- For DB errors verify that the deploy log shows migrations and the DB binding points to your database.
- For decryption failures restore the original key. A replacement cannot unlock existing records.
- Redact hostnames, secrets and callback parameters before sharing logs.

[Deploy button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/) · [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
