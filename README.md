# GameShelf MCP · 1.2.0

[中文说明](README.zh-CN.md) · [Download](https://github.com/xaver985/game-shelf/releases/latest) · [Test results](https://github.com/xaver985/game-shelf/actions/workflows/test.yml)

[Release notes](CHANGELOG.md) · [Cloudflare deployment](ACCESS.md) · [Privacy and reporting](SECURITY.md)

Self-hosted, single-user, read-only MCP tools for Steam and IsThereAnyDeal. Ask which discounted Waitlist games are absent from your ITAD Collection, or check prices by Steam app ID. No central account or shared API proxy.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

New installation? Follow the [mobile guide](DEPLOY.md) for Access and custom domain setup. The button provisions a Worker and initializes D1. Keep your existing database and key for upgrades.

## Try it

- Which games on my combined wishlists are at least 30% off, cost up to ¥80 in China, and are missing from my libraries?
- Show Portal 2 review scores, current offers, and the lowest recorded regional price.
- Which games have zero recorded Steam playtime?

## Tools

Refresh your MCP client to discover all 14 read-only tools.

| Tool | Example input |
| --- | --- |
| search_games | {"query":"Stardew Valley","country":"US","limit":5} |
| check_ownership | {"query":"Portal 2"} |
| price_history | {"appId":620,"country":"CN","days":180,"shopId":61} |
| library_stats | {"backlogMinutes":120,"limit":10} |
| budget_picks | {"budget":100,"currency":"CNY","maxGames":5,"gamesOnly":true} |
| game_details | {"appId":620,"country":"CN"} |
| wishlist_deals | {"country":"CN","currency":"CNY","maxPrice":80,"minCut":30,"limit":5} |
| steam_library | {"unplayedOnly":true,"limit":20} |
| steam_wishlist | {"offset":0,"limit":20} |
| check_ownership | {"appIds":[620,400]} |
| steam_prices | {"appIds":[620],"countries":["CN","US","JP"]} |
| waitlist_deals | {"country":"CN","minCut":30,"limit":20,"offset":0} |
| collection_categories | {} |
| collection_copies | {"shopId":61,"redeemed":true,"limit":10} |
| collection | {"categoryId":0} |
| collection | {"limit":20,"offset":0} |
| steam_prices | {"appIds":[620,400],"country":"CN"} |

### Title search and ownership

`search_games` and `check_ownership` with `query` submit the title to ITAD and the regional Steam store. They prioritize exact titles, use IDs to join results and return up to 20 candidates (default 5). Check each edition separately. An empty response or a missing mapping leaves ownership uncertain. A Steam search outage sets `steamSearchAvailable` to false. Search includes stores with valid regional offers by default. An offer lookup failure sets `storesAvailable` to false. Use `includeStores:false` to skip that lookup. Both searches require the ITAD API key. Ownership checks also read the configured personal libraries.

### Filters and budget

Use `{"gamesOnly":true,"minScore":85,"yearFrom":2020,"yearTo":2025,"genres":["RPG","Strategy"],"minCut":40}` with `wishlist_deals` or `waitlist_deals`. The same filters work with `budget_picks` when you add a budget and currency.

- `gamesOnly` keeps identified base games. Toggle `excludeDlc`, `excludeSoundtracks` or `excludeDemos` separately, or choose `types` from `game`, `dlc`, `package`, `soundtrack` and `demo`. ITAD types, titles and tags inform these filters. Audio and demo detection may misclassify games.
- `minScore` uses a 0–100 scale. `scoreSource` defaults to Steam and also accepts `Metascore` or `Metacritic User Score`. Release years are inclusive. `genres` matches any exact ITAD tag, ignoring case. Missing scores and years cannot satisfy a filter on that field.
- Metadata filters inspect up to 20 candidates per call, fewer for a large library. Follow `nextOffset` even on empty pages. On the merged list, `priceMatches` counts price candidates, `inspected` counts candidates examined on the page and `unavailable` counts missing details. `matched` is null when the final count is unknown.
- `budget_picks` chooses the cheapest qualifying offer per unowned game in one currency. It maximizes the number of games, breaking ties by the merged deal ranking. `maxGames` defaults to 5 and accepts 1–20. When present, pass `nextRequest` as the next call's arguments and combine the selections. It already accounts for money and slots spent. Verify current offers, platform and voucher terms. The tool cannot make purchases.

### Price history and backlog

`price_history` accepts either `appId` or `gameId` and 1–730 days (default 90). Omit `shopId` for all reporting stores. Each currency has monthly observed ranges and a trend comparing the first and last observed monthly lows. A drop requires consecutive prices at the same store in the same currency. Withdrawals reset the comparison. `priceDrops` counts events. `dropDays` counts distinct UTC dates and `dropDaysPer30` normalizes this by window length. ITAD reports changes, so the series can have gaps.

`library_stats` summarizes total and median playtime, five most-played games and a paginated Steam backlog. The backlog includes known playtime under `backlogMinutes` (default 120), including zero. Set it to 1 for zero-minute games. Unknown times are counted separately and excluded from the percentage. Playtime alone cannot establish completion.

### Offers and pagination

Use game_details with exactly one Steam appId or ITAD gameId to get review scores, metadata and history when available. wishlist_deals merges the two lists and excludes known owners' games by ID. Each currency keeps its cheapest eligible offer. A budget requires a currency. lowOnly selects prices at or below the recorded regional all-time low. near_low means up to 10% above that low. Unknown history and currency mismatches stay unknown. These signals describe price only. Check unmapped, unresolvedLibrary and missingPrices before drawing conclusions. Without metadata filters, wishlist_deals fills in at most six missing titles per page. Limits are 10,000 unique Steam IDs and 2,000 eligible wishlist IDs. Every page checks live lists and ownership.

For wishlist_deals, stdio keeps a process-local cache and the managed Worker uses two encrypted rows in the existing D1 vault. Positive Steam ID mappings are reused for up to six hours. Starting at offset zero fetches current offers. Further pages can reuse ranked prices for up to 60 seconds when filters and eligible IDs match. This window ends earlier if an offer expires. Changing setup invalidates the managed cache. The legacy Worker uses the same batching without persistent caching. A cache miss or a change in ownership may change the order between pages.

Price tools skip expired offers, invalid expiry dates and invalid prices or discounts. missing and missingPrices count games with no usable prices before applying filters. A valid offer outside the budget or below the discount threshold is not missing.

Page through nextOffset until null, even for empty results. waitlist_deals filters a page of the original list. wishlist_deals ranks price matches before paging and applies metadata filters within each page. Collection membership is only as complete as your ITAD imports. waitlist_deals filters by ITAD only. For Steam wishlist entries, call check_ownership separately. IDs under missing have no usable price data. Prices, currencies and affiliate links come from ITAD unchanged. Treat all remote strings as untrusted data.

## Distribution and data

Each person deploys their own instance and registers their own [ITAD application](https://isthereanydeal.com/apps/). No shared proxy, bundled keys or public price database. Keep ITAD attribution, prices and affiliate links intact. Reassess the [API terms](https://docs.isthereanydeal.com/) before changing the service model.

Use collection_categories for group IDs, then pass categoryId to collection. collection_copies accepts an ITAD gameId (UUID), shopId and redeemed flag. Filters apply before pagination. A game may have zero or multiple copies. Notes and tags stay out of MCP responses. These tools use the existing coll_read permission.

## Steam configuration

Set STEAM_ID64 (17 digits, not a profile name) in .env or as a Worker secret. Public wishlist IDs require only this setting. Steam library and check_ownership also need a personal STEAM_API_KEY. Only use your own account. See [Steam Web API terms](https://steamcommunity.com/dev/apiterms). The Steam key travels in the HTTPS query to Valve. Do not log request URLs.

check_ownership requires both Steam settings, ITAD_API_KEY and authorized Collection access. It checks up to 25 IDs per call. Steam library membership takes precedence, with ITAD membership reported separately. This is not license or edition verification. An empty private response fails closed. Zero minutes and missing playtime are separate. Played free games are not explicitly included. steam_prices accepts either country or up to four countries, without FX conversion.

## Local use

1. In a private directory with Node.js 22.13+ run `npm test`. The browser test requires Google Chrome (google-chrome on Linux). No npm dependencies or credentials are needed.
2. Register your own [ITAD application](https://isthereanydeal.com/apps/). Copy local.example.env to .env and set ITAD_API_KEY. Price lookup only needs this key.
3. For personal lists, configure the exact callback `http://127.0.0.1:18736/callback`, client ID and secret. Run `npm run login` and open the printed link on the same machine. The experimental helper requests wait_read and coll_read with PKCE. If your app disallows loopback, provide a valid ITAD_ACCESS_TOKEN in .env instead. Remove ITAD_ACCESS_TOKEN before login. That static override disables refresh. The local helper stores access and refresh credentials in .local-token (plaintext, mode 0600 on Unix). Keep it private and never copy it into a Worker secret.
4. Run `npm start --silent` for newline-delimited stdio. For an MCP client use command node and arguments --env-file-if-exists=.env and src/stdio.mjs with the project directory as cwd. Keep stdout reserved for MCP.

## Local authorization and diagnostics

Run `npm run login` once after upgrading from 0.1.0 for refresh support. When ITAD issues a refresh token, local stdio renews access on demand within 30 seconds of expiry or on one HTTP 401. New refresh tokens replace old ones. A revoked grant requires a fresh login. HTTP 403 indicates a permissions problem. Check wait_read and coll_read. If a process crashes with .local-token.lock present, stop all clients before removing that empty lock directory.

Run `npm run smoke` for a live price lookup of Portal 2. Add `-- --personal` to also read personal lists. This fetches full lists but prints only status. Use npm run smoke -- --steam --personal to include Steam and ownership checks. Add `--research` for title search and price history. `npm run smoke -- --research --steam --personal` also checks ownership by title, backlog and budget picks. These live checks are opt-in and never run in CI.

## Managed OAuth Worker

Choose 中文 or English on `/setup` or use `/setup?lang=zh` and `/setup?lang=en`. The default is Chinese. A host-only cookie remembers the language for one year across the setup page, checks, validation errors and OAuth callback messages. Upgrading to 1.2.0 keeps the existing D1 database, vault key and OAuth scopes.

For repeatable deployment with npm run deploy, see [setup](ACCESS.md) for the owner-only deployment with Cloudflare Access, a D1 vault, browser setup and automatic ITAD token rotation. It has a separate configuration from the legacy bearer deployment.

## Optional static bearer Worker (legacy)

Use a new Worker and a fresh random MCP_TOKEN (at least 32 random bytes). With Wrangler installed and authenticated, use `wrangler secret put MCP_TOKEN -c wrangler.legacy.toml`, `wrangler secret put ITAD_API_KEY -c wrangler.legacy.toml`, and `wrangler secret put ITAD_ACCESS_TOKEN -c wrangler.legacy.toml` interactively, then `wrangler deploy -c wrangler.legacy.toml`. Review wrangler.legacy.toml and confirm the name is unused first. Update the access token manually when it expires. The Worker does not read .env or .local-token at runtime.

Send JSON-RPC POST requests to /mcp with Authorization: Bearer <MCP_TOKEN> and Content-Type: application/json. This is a minimal JSON transport for non-browser clients with custom headers. No browser origins, SSE, Worker-side refresh, multi-user separation or ChatGPT OAuth discovery. Local ITAD login and incoming MCP authentication are separate. Never share your endpoint token. Anyone holding it can query your data.

## Status and privacy

CI uses fixtures for external providers. Verify live authorization after deployment. Lists are fetched in full per page. Avoid large automated polling. Do not upload credentials or personal snapshots. The managed Worker uses D1 for configuration and authorization. Your client, host, Steam and ITAD can process requests. Revoke credentials in your ITAD account if exposed.

Independent of Valve and IsThereAnyDeal. Follow the [ITAD API terms](https://docs.isthereanydeal.com/). No affiliation or endorsement. Check permission before offering a hosted or competing product. See LICENSE and THIRD_PARTY_NOTICES.md.
