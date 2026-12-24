# GameShelf MCP

[中文](README.zh-CN.md) · [Download](https://github.com/xaver985/game-shelf/releases/latest) · [Changelog](CHANGELOG.md) · [Test results](https://github.com/xaver985/game-shelf/actions/workflows/test.yml)

GameShelf is a self-hosted MCP server for Steam and [IsThereAnyDeal](https://isthereanydeal.com/) (ITAD). Before you buy a game on sale, you can ask your MCP client whether you already own it, how today's price compares with past sales and what else on your wishlists fits your budget.

Each instance serves one person. All 15 tools are read-only. They can't place orders or change your lists.

## Questions to try

- Do I already own Stardew Valley? If several editions match, show me the Steam and ITAD records for each.
- Which games can I claim for free before tomorrow? Include the claim links and any eligibility notes.
- Which games did I play most over the last two weeks?
- How does today's US price for Portal 2 compare with the lowest price in the past three months?
- I have $30 to spend across both wishlists. Which RPGs can I get if I stick to base games with at least 85% positive Steam reviews?
- How many games in my Steam library have less than two hours of playtime? How many have exactly zero minutes?

## Getting started

For ChatGPT or another remote MCP client, deploy a private Worker on Cloudflare. If your desktop client can start a local process over stdio, you can run GameShelf with Node.js and skip the domain setup.

### Cloudflare

Start with the [illustrated setup guide](DEPLOY.md). Protect the entire hostname with Cloudflare Access and allow only your own account. Anyone you admit can query the same library.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

The button creates a Worker and initializes D1. Once you've connected a custom domain, open `/setup` in a private browser window. You should see an Access sign-in page or a denial. Sign in, enter your credentials, connect ITAD and run the connection check. The page opens in Chinese by default. Choose **English** in the top right or open `/setup?lang=en`. Your browser remembers the choice.

Your MCP client and ITAD use separate callback URLs. Replace `YOUR-HOST` with your domain in the examples below.

| URL | Where to enter it |
| --- | --- |
| The callback URL shown by your MCP client | Cloudflare Access, under Managed OAuth |
| The `https://YOUR-HOST/itad/callback` URL shown on the setup page | Your ITAD application's callback settings |
| `https://YOUR-HOST/mcp` | The MCP server address in ChatGPT or your other client |

**Upgrading an existing Worker?** Follow the [deployment and upgrade guide](ACCESS.md). Version 1.4.1 uses your existing D1 database, `VAULT_KEY` and ITAD permissions. Back up the key separately. Replacing it will leave you unable to decrypt your saved settings.

### Local setup

Use Node.js 22.13 or later. Extract the source into a private directory and open a terminal there. Copy `local.example.env` to `.env`. To try a price lookup, set just the ITAD API key and run `npm run smoke` to check Portal 2.

| What you want to do | What to configure |
| --- | --- |
| Search titles, check giveaways, subscriptions, reviews and prices | [Register an ITAD app](https://isthereanydeal.com/apps/) and set `ITAD_API_KEY` |
| Read your Steam wishlist | Set `STEAM_ID64` to your 17-digit account ID and make your wishlist public |
| Read your Steam library and playtime | Set `STEAM_ID64` and get a personal [`STEAM_API_KEY`](https://steamcommunity.com/dev/apikey) |
| Read your ITAD Collection, categories and Waitlist | Set `ITAD_CLIENT_ID` and `ITAD_CLIENT_SECRET`, then sign in as described below |

Ownership checks need both your Steam library and ITAD Collection, as well as the ITAD API key. To combine wishlists or plan purchases, complete all four rows.

To sign in to ITAD locally, register `http://127.0.0.1:18736/callback` as the callback URL. Run `npm run login` and open the printed link on the same computer. The login helper requests `wait_read` and `coll_read`.

In your MCP client, set the working directory to the project root, use `node` as the command and pass `--env-file-if-exists=.env` and `src/stdio.mjs` as two arguments. You can also run `npm start --silent` in a terminal. The process waits for newline-delimited MCP requests on standard input.

## Tool reference

You can ask questions in plain language. If you're calling tools directly, the examples below are JSON arguments. Prices default to the China region (`CN`). Set `country` for a different market. GameShelf keeps the original currencies and doesn't convert prices.

### Find a game and check its price

| Tool | Example arguments | What you get |
| --- | --- | --- |
| `search_games` | `{"query":"Stardew Valley","country":"US","limit":5}` | Matching Steam and ITAD IDs and stores with current offers |
| `check_ownership` | `{"query":"Portal 2"}` | Steam library and ITAD Collection matches for each candidate |
| `game_details` | `{"appId":620,"country":"US"}` | Reviews, subscription services, current offers and store lows |
| `steam_prices` | `{"appIds":[620,400],"countries":["CN","US"]}` | Regional offers for a batch of Steam games |
| `giveaways` | `{"expiresWithinHours":24,"limit":10}` | Free offers ending within a day, with claim links and deadlines |
| `price_history` | `{"appId":620,"country":"US","days":180,"shopId":61}` | Six months of Steam price ranges and price drops |

`giveaways` lists active promotions from ITAD. It has no country selector. Check the store's eligibility rules and make sure the offer lets you keep the game. Omit `expiresWithinHours` to include offers without a known end date. Follow `nextOffset` even if filtering leaves a page empty. `invalidCount` tells you how many malformed promotions were skipped.

`game_details` shows which services list a game in `subscriptions`, along with any known leaving dates. Your own subscription status isn't checked. `storeLows` gives each store's lowest recorded price and date. Add `"includeStoreLows":true` to `steam_prices` for the same comparison across games. An empty list means no matches were found. A `null` value means no reliable data was available. If only some records could be read, `subscriptionsIncomplete` or `storeLowsIncomplete` flags the partial result.

For a quick comparison, `game_details` reports the three-month, one-year and all-time lows in `historyLow.m3`, `historyLow.y1` and `historyLow.all` when available. Use `price_history` for the timing and frequency of drops.

Title searches put exact matches first and return five candidates by default, up to 20. Editions can share a name, so GameShelf uses IDs to match records. If you know the Steam App IDs, pass `{"appIds":[620,400]}` to `check_ownership` instead of a title. Both that tool and `steam_prices` accept up to 25 IDs.

`not_listed` means neither source lists the game. `unmapped` means a cross-store ID is missing. An incomplete import can hide a purchase, and a manually added Collection entry doesn't guarantee an activated copy. If `unredeemedCopies` is positive, check those copies before buying again. It counts only copies ITAD marks as unredeemed. If those copies are the only match, the status is `unredeemed_copy`. A missing game ID or failed lookup gives `null`. `mappingInvalid` flags a malformed ID. When `copiesIncomplete` is true, a positive count is a lower bound and an unknown count stays `null`.

For `game_details` and `price_history`, supply either a Steam `appId` or an ITAD `gameId` (UUID). For `steam_prices`, use `country` for one market or `countries` for up to four.

**How often does the price drop?** If two shops lower their prices on the same day, that counts as two drops (`priceDrops`) on one UTC date (`dropDays`). GameShelf compares consecutive prices at the same shop in the same currency. Withdrawing an offer resets the comparison. `dropDaysPer30` gives the average number of days with a drop per 30 days.

`price_history` requests 90 days by default and accepts 1–730 days. Omit `shopId` to include all reporting stores in the region. The trend compares the first and last observed monthly lows in each currency. ITAD records changes, so there may be months with no observations.

### Find deals within a budget

| Tool | Example arguments | What you get |
| --- | --- | --- |
| `wishlist_deals` | `{"country":"US","currency":"USD","maxPrice":15,"minCut":30}` | Games from either wishlist at least 30% off and $15 or less **each** |
| `waitlist_deals` | `{"country":"US","minCut":50,"limit":20}` | Games at least half off on your ITAD Waitlist |
| `budget_picks` | `{"country":"US","budget":30,"currency":"USD","maxGames":5}` | Up to five games for $30 **in total** |

The combined wishlist merges entries by ITAD ID and excludes known purchases from both libraries. The ITAD-only tool checks your Collection only. You can set `includeOwned` to `true` on either deals tool to see games you own.

To see Steam keys sold by Fanatical that expire in the next two days, use `{"shops":["Fanatical"],"drm":["Steam"],"expiresWithinHours":48}`. This also works with `game_details` and `steam_prices`. Use `{"shops":["Steam"]}` for Steam’s own listings. A `drm` filter requires an explicit activation platform, which even a direct Steam offer can omit. Each list matches any exact name, ignoring case. Offers must meet all supplied filters before price comparison. A deadline filter requires a known future expiry. Only `shops` narrows the separate store history.

Both `maxPrice` and `budget` require a currency. To fit as many games as possible into your budget, `budget_picks` takes the cheapest qualifying offer for each game and starts with the lowest prices. Ties follow the combined wishlist's ranking by historical low and discount. The default cap is five games, adjustable from 1 to 20.

The default `strategy` is `count`. Use `discount` for the biggest percentage cuts first, `low` for games at or near their regional low, or `expiry` for the earliest known deadlines. These choices rank each game's cheapest qualifying offer and skip games you can no longer afford. Only `count` aims to maximize the number of games.

If two offers for the same game have the same price and discount, GameShelf prefers the earlier known deadline. Check the activation platform, voucher terms and expiry before buying.

Pass `nextRequest` unchanged to continue a plan. It carries the remaining budget, open slots and a `snapshotId` that identifies the ranked offers. If a price or deadline changes the list, an offer expires during the lookup or an older client omits the ID on a later page, you'll get `restartRequired: true`. Discard earlier picks and start again with your original budget and filters. The interrupted page charges nothing.

All three tools support review, genre and release date filters. For example, pass these arguments to `wishlist_deals` to find RPGs or strategy games released since 2020 with at least 85% positive Steam reviews.

```json
{
  "country": "US",
  "gamesOnly": true,
  "genres": ["RPG", "Strategy"],
  "minScore": 85,
  "yearFrom": 2020
}
```

- `gamesOnly` keeps titles identified as base games. You can also set `excludeDlc`, `excludeSoundtracks` or `excludeDemos` individually. GameShelf uses titles and tags to help identify soundtracks and demos, so it may miss or misclassify some entries.
- `genres` matches any exact ITAD tag, ignoring case. Use `types` for product categories such as `game`, `dlc`, `package`, `soundtrack` and `demo`.
- `minScore` uses a 0–100 scale. `scoreSource` defaults to `Steam` and also accepts `Metascore` or `Metacritic User Score`. Both `yearFrom` and `yearTo` are inclusive. Games with a missing score or year can't pass a filter on that field.

### Explore your library

| Tool | Example arguments | What you get |
| --- | --- | --- |
| `library_stats` | `{"backlogMinutes":120,"limit":10}` | Total and median playtime, your five most-played games and a page of your backlog |
| `steam_library` | `{"unplayedOnly":true,"limit":20}` | Games with exactly zero recorded minutes |
| `steam_wishlist` | `{"limit":20,"offset":0}` | Public wishlist IDs in priority order |
| `collection_categories` | `{}` | ITAD categories and their IDs |
| `collection` | `{"categoryId":0}` | One category of your ITAD Collection. Omit the ID to browse all categories |
| `collection_copies` | `{"shopId":61,"redeemed":true}` | Steam copies marked as redeemed. You can also filter by `gameId` |

For the last two weeks, both library tools show total minutes (`recentMinutes`), the number of games played (`recentGames`) and the top five (`mostPlayed2weeks`). Use `{"recentOnly":true}` in `steam_library` to page through active games by `minutes2weeks`. If the two Steam responses disagree, the game keeps its library minutes and shows `recentConflict`. Missing or conflicting data leaves the two-week totals and top five at `null`. In that case, `recentOnly` reports an error.

By default, your backlog includes games with less than two hours of recorded playtime, including zero. Unknown playtime is counted separately and left out of the backlog percentage. Set `backlogMinutes` to 1 to see just the zero-minute games. Playtime alone can't tell you whether you've finished a game. Steam queries don't request additional free games based on play history.

An ITAD game can have several copies or no recorded copies. Copy results omit private notes and tags.

## Common questions

**Can I search in Chinese?** Yes. For example, `星露谷物语` and `《星露谷物語》` both search for Stardew Valley. Both title tools handle Chinese title marks and full-width digits. For names on the [alias list](src/title-aliases.mjs), they can also send one English search to Steam and ITAD. `aliasMatch` marks an exact match on the English name. If the extra lookup fails, `aliasUnavailable` flags any results that came from the first search alone. If a translation isn't listed, try the original title or pass `{"appIds":[413150]}` to `check_ownership` for Stardew Valley. An empty search leaves ownership unknown.

**Why is `giveaways` missing?** Version 1.4.1 lists 15 tools. Check that your client connects to the updated server and refresh its tool list. Allow a little time for the change to appear.

**Why is there another page when this one is empty?** `waitlist_deals` filters one page of your original list at a time. `wishlist_deals` ranks price matches first, then checks details like scores within each page. A call can check details for up to 20 games. If `nextOffset` has a value, use it as `offset` with the same filters. Stop when it returns `null`. For `wishlist_deals`, also pass the returned `snapshotId`. If `restartRequired` is true, start over without `offset` or `snapshotId`. Older clients can still use `offset` alone, but then changes between pages may go undetected.

<details>
<summary>Prices, missing data and caching</summary>

- `lowOnly` selects prices at or below the recorded regional low. `near_low` means up to 10% above that low. If there's no comparable low in the same currency, the result is `unknown`. The merged list keeps the cheapest qualifying offer per game and currency.
- `missing` and `missingPrices` flag games with no usable offers before filtering. Expired or malformed offers are ignored. `unmapped` and `unresolvedLibrary` count unmatched Steam IDs on your wishlist and in your library respectively.
- `priceMatches` counts games that meet the price filters. For a budget plan, each must fit the current balance on its own, in the selected currency and precision. `inspected` counts games checked on this page and `unavailable` counts missing or invalid details. When the final count is still unknown, `matched` is `null`.
- Merged queries support 10,000 unique Steam IDs and 2,000 eligible wishlist games. Without metadata filters, `wishlist_deals` looks up at most six missing titles per page.
- Each page reads the personal lists again. Confirmed ID mappings can be reused for six hours. Starting at `offset` zero fetches current prices. Later pages can reuse ranked offers for up to 60 seconds if the price filters and eligible IDs match. An earlier offer expiry ends that window. Results can move between pages as lists and prices change.
- GameShelf can reuse public metadata for up to 128 games for one hour. Queries with `expiresWithinHours` always refresh prices. Subscription listings, per-store history and copy checks are fetched on demand.
- Local stdio caches data in memory. The managed Worker uses three encrypted D1 rows and invalidates them when you save settings. The legacy Worker has no persistent cache.

</details>

<details>
<summary>How can I tell why a call is slow?</summary>

GameShelf can look up two markets at a time. If you request store lows, it fetches them alongside current prices. Wishlist batches and detail checks also run two at a time. Each new request starts as soon as a slot is free, and the results keep their original order.

For a quick check, run `npm run smoke -- --metrics` with your ITAD API key. Add `--metrics` to any of the smoke checks below to see the same counters. MCP clients that expose response metadata can read them at `result._meta["gameshelf/performance"]` on successful and failed tool calls.

- `elapsedMs` measures time in the tool, including waits for providers. `requests` counts Steam and ITAD data requests, including retries. `failedRequests` counts network failures and non-2xx responses. `retries` counts repeat requests after a 401. A retry can succeed, so a failed attempt can appear alongside a valid result. OAuth exchanges and storage operations are outside the request count.
- `mappingHits` and `mappingMisses` count Steam IDs. `infoHits` and `infoMisses` count game details. `priceHits` and `priceMisses` count attempts to reuse a ranked price list. A fresh first page or a relative deadline filter skips that check.
- `cacheReadErrors`, `cacheWriteErrors` and `cacheOversize` distinguish storage failures from entries skipped because of size.

Counters start at zero for each call. They contain no titles, IDs, queries, URLs or credentials. GameShelf saves no performance history and sends no metrics to third parties.

If a required lookup fails, GameShelf stops scheduling work for that call. It waits for requests already in flight, including any token refresh, write and lock release, before returning the first error and final counters. For provider errors, `result._meta["gameshelf/route"]` identifies the API path without the query string. Optional data such as store lows can still be unavailable without failing a price lookup.

When ITAD rate-limits a call, the error text includes `ITAD HTTP 429`. If ITAD sends a valid `Retry-After`, GameShelf also returns the wait in seconds in a separate text block and in `result._meta["gameshelf/retryAfterSeconds"]`. It accepts whole seconds and HTTP dates, rounds up to the next second and caps the hint at 86,400 seconds. Missing, invalid or expired values produce no hint. GameShelf never sleeps or retries on a 429. Clients with their own backoff can use the longer of the two delays and wait once.

</details>

<details>
<summary>Testing and local sign-in</summary>

- `npm test` uses fixtures and needs no account or npm dependencies. The browser test needs Google Chrome (`google-chrome` on Linux).
- `npm run smoke` checks a live Portal 2 offer. `npm run smoke -- --research` also checks title search, giveaways, subscription listings, store lows and price history. With all accounts configured, run `npm run smoke -- --research --steam --personal`. It reads full lists and prints only status. `NO SAMPLE` means a live call succeeded with no records to check. CI runs offline tests.
- `steamSearchAvailable: false` means the regional Steam search was unavailable. `storesAvailable: false` means the store lookup failed. Set `includeStores` to `false` in `search_games` to skip it.
- Local login uses PKCE. When ITAD supplies a refresh token, GameShelf renews access on demand near expiry and retries once on a 401. Sign in again after a revoked grant or `invalid_grant`. For ITAD 403 errors, check the read permissions. If upgrading from 0.1.0, sign in again once.
- If your ITAD app disallows loopback callbacks, you can set a valid `ITAD_ACCESS_TOKEN` in `.env`. That override disables automatic refresh. Remove it before running the login helper again.
- `.local-token` stores credentials in plain text with mode `0600` on Unix. If a crash leaves an empty `.local-token.lock` directory, stop every client using that directory before removing the lock.

</details>

<details>
<summary>Legacy Worker with a static bearer token</summary>

This option is for non-browser clients that support custom headers. Check `wrangler.legacy.toml` and choose a separate, unused Worker name. Generate `MCP_TOKEN` from at least 32 random bytes. Sign in to Wrangler and enter the secrets interactively.

```sh
wrangler secret put MCP_TOKEN -c wrangler.legacy.toml
wrangler secret put ITAD_API_KEY -c wrangler.legacy.toml
wrangler secret put ITAD_ACCESS_TOKEN -c wrangler.legacy.toml
wrangler deploy -c wrangler.legacy.toml
```

Send a JSON-RPC POST to `/mcp` with `Authorization: Bearer <MCP_TOKEN>` and `Content-Type: application/json`. Anyone holding `MCP_TOKEN` can query your data. The Worker uses `ITAD_ACCESS_TOKEN` for ITAD requests. Replace it manually when it expires. This mode doesn't support browser origins, SSE or ChatGPT OAuth discovery. The Worker can't read your local `.env` or `.local-token`.

</details>

## Privacy and data sources

Title searches send the query to the Steam store and ITAD. Steam Web API requests include a key in the URL, so turn off request URL logging. Treat titles and links from external sources as untrusted data. Keep `.env`, `.local-token`, callback links and personal lists private. Revoke exposed credentials with the provider. See [security and reporting](SECURITY.md).

GameShelf is independent of Valve and IsThereAnyDeal. Preserve ITAD attribution, original prices and affiliate links. Before offering a hosted service or changing how you distribute the project, review the [Steam Web API terms](https://steamcommunity.com/dev/apiterms) and [ITAD API terms](https://docs.isthereanydeal.com/). See the [license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
