# GameShelf MCP

[中文](README.zh-CN.md) · [Download](https://github.com/xaver985/game-shelf/releases/latest) · [Changelog](CHANGELOG.md) · [Test results](https://github.com/xaver985/game-shelf/actions/workflows/test.yml)

GameShelf is a self-hosted MCP server for Steam and [IsThereAnyDeal](https://isthereanydeal.com/) (ITAD). Before you buy a game on sale, you can ask your MCP client whether you already own it, how today's price compares with past sales and what else on your wishlists fits your budget.

Each instance serves one person. Version 1.5.3 offers 15 read-only tools by default and 18 with history enabled on a managed Worker. They can't place orders or change your lists.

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

**Upgrading an existing Worker?** Start with [preflight and rollback](docs/history-release.md), then follow the [deployment guide](ACCESS.md). Keep the same D1 database, `VAULT_KEY` and ITAD permissions. Back up the key separately. A replacement key cannot decrypt your saved settings.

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

### Daily history on the managed Worker

Ask “What changed since the previous official Beijing day? Separate confirmed price drops, changes in access and missing evidence.” A fresh client can answer from the stored dates. The default Worker, the legacy Worker and stdio expose 15 tools. On a managed site, the optional server setting `HISTORY_MODE=read` adds three read-only tools after Access. `HISTORY_MODE=daily` also accepts the scheduled event. Setting a runtime mode alone preserves the existing triggers. Use `tools/list` to check the actual connection. No MCP method starts collection, changes the account or schedules work.

| Question | Tool | Example arguments |
|---|---|---|
| Is today's report ready? Check sampling times, coverage, the first official result, last attempt and any wait. | `snapshot_status` | `{}` |
| What was observed? Include every covered shop, listing details, and games without quotes. | `daily_snapshot` | `{"scope":"paid","view":"official","limit":20}` |
| What changed? Check the nearest earlier official date and distinguish reminders from changes. | `daily_changes` | `{"view":"official","limit":20}` |

1. Start with `snapshot_status`. An omitted `date` means today in `Asia/Shanghai`. To reopen a day pass a retained `YYYY-MM-DD` string. The window includes today and 29 prior Beijing dates. All three calls cover paid ITAD offers for CN in integer CNY fen. Direct Steam Store, GOG and Epic scans are outside coverage. `scope: "giveaway"` returns `disabled`. The separate `price_history` tool keeps its original market and UTC rules.
2. Check `official`, `latestAttempt` and `schedule` separately. The first eligible complete publication fixes the day. A complete empty list (`empty`) and a covered game with `no_offers` differ from `missing`, `partial` or `failed`. A job may be `running` or `waiting` with a `retryAt` while there is no publication. A late or failed retry cannot overwrite a winner. The default view never substitutes yesterday's price. Use `latest` on the two paged tools to inspect the newest attempt.
3. Read `daily_snapshot` for the two dates and match their `snapshotId` values with `daily_changes.snapshotId` and `baselineSnapshotId`. Only `adjacent` is a day-over-day comparison. `gap` describes separated observations and `no_baseline` cannot prove a new offer. An expired day is unavailable. Follow `nextCursor` through even a short page until null. Pass its exact value as `cursor` with the same tool and arguments, including `limit` (1–20). Restart the whole scan after a change, at Beijing midnight or after 15 minutes, whichever comes first.
4. An absent quote, a mixed-midnight run or an uncertain match cannot establish a zero price or an ended sale. Review `sourceCoverage`, `historyCoverage`, each listing's basis and the result message. Unregistered older packages leave history unknown until verified registration. A legacy nonempty Steam library without per-app traces may leave Steam attribution unknown even when price coverage is complete. An independent collection or subscription change may still be visible. A catalogue reassignment alone does not establish a change in ownership.
5. Compare `price.deltaMinor` and `price.totalDeltaMinor` independently. Negative means cheaper. Edition, shop, platform, activation, voucher, license and renewal conditions matter. A reminder can describe an unchanged offer. `not_found` cannot prove non-ownership. A subscription, a base game or an unredeemed copy cannot establish every edition or DLC entitlement. Without separate confirmation, eligibility stays unknown or blocked. Historical pages cannot authorize a current purchase. Recheck conditions before acting.

For a partial day, check `snapshot_status.latestAttempt.prices`. The counts `activeQuoteGames`, `inactiveOnlyGames`, `noOfferGames` and `unknownGames` partition requested IDs at sampling time. An explicit `deals: []` covers that game with no returned offer. An omitted row stays unknown even for an unreleased or subscription product. With two or more registered attempts including the latest, a usable latest price table and no conflict, `missingInEveryRegisteredAttempt` counts the intersection of missing IDs. Inspect `daily_snapshot` with `view: "latest"` for `missing_in_every_registered_attempt` in `issues`. Never fill a gap with a different market, a live price or a different attempt.

For an optional product-level observation, call `daily_snapshot` with `{"view":"listings","limit":20}`. Read **`listingObservation.items`** and follow the outer `nextCursor`. Each day uses its official sample first, or a verified last partial sample with only localized missing rows. Only `reason=observed` supplies a `listedDeltaMinor` against the preceding Beijing date. A UUID from an ITAD link is a clue with no guaranteed lifetime. Keep this separate from strict changes, checkout, purchase advice and alerts. See [selection and pairing rules](docs/history-release.md).

[Worker modes, upgrades and rollback](docs/history-release.md) · [Offline fixture settings](history.example.json). History and Cron are off by default. After approval, use a [reviewed deployment inventory](history.example.env) to manage the 08:45 slot, bounded waits and cleanup of confirmed records outside the active revision’s 30-date window. Preserve unrelated schedules when stopping collection. Rehearse with `node --test test/worker-history.test.mjs`. For an approved installation, check the D1 schema, single-owner Access and saved Steam and ITAD setup first. The first matching event can establish a fresh profile. The optional 08:45 Beijing slot cannot guarantee a 09:00 publication. Reconnect the client after changing modes.

## Common questions

**Can I search in Chinese?** Yes. For example, `星露谷物语` and `《星露谷物語》` both search for Stardew Valley. Both title tools handle Chinese title marks and full-width digits. For names on the [alias list](src/title-aliases.mjs), they can also send one English search to Steam and ITAD. `aliasMatch` marks an exact match on the English name. If the extra lookup fails, `aliasUnavailable` flags any results that came from the first search alone. If a translation isn't listed, try the original title or pass `{"appIds":[413150]}` to `check_ownership` for Stardew Valley. An empty search leaves ownership unknown.

**Why is `giveaways` missing?** The 15 base tools in 1.5.3 include giveaways. Check that your client connects to the updated server and refresh its tool list. Allow a little time for the change to appear.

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
- The archive keeps one official reference per account revision, source, market, currency, group, scope version and Beijing day. The first eligible package to commit wins. A new session can read it by day and verify the full package. A damaged reference returns an error. The managed site maintains an opaque revision in encrypted settings. Only the enabled scheduled handler collects and publishes on the Worker. MCP reads never start collection.
- The local host uses `snapshotApplication(db, {key, clock})` in `src/snapshot-application.mjs`. Create a profile with `newSnapshotProfile({env, request})` and pass it to `await app.create(profile)`. Use only a synthetic provider and a local test database. Keep the opaque revision with the trusted profile. `await app.open(profile)` reopens it without writing. A successful result has `status: "ok"` and `session`. Normal refresh keeps the same revision. On a switch or an authorization of uncertain continuity, use `await session.switchAccount(newSnapshotProfile(source))` and the returned session. A return to the original account also requires a fresh revision.
- `await session.collect()` seals, registers, reads back and conditionally publishes one attempt. `published` fixes the first complete daily price. `additional` preserves a separate round. `partial`, `failed` and `cross_midnight` are diagnostic observations. Use `session.list({date})`, `session.read({date, reference})` and `session.official({date})` to read them or the winner. Each retry starts fresh. An attempt crossing midnight belongs to its start date and cannot win.
- `session.report()` compares today's publication with yesterday's. For the newest observation use `{view: "latest"}`. Set `baselineDate` to compare an older retained day. Missing publications yield `missing`. Today's registered attempts without a winner or an incomplete latest observation yield `partial`. The service verifies both publications and both day indexes (64 observations per day, 24 MiB combined). `inventory` separates complete, partial and failed rounds. Confirmed history concerns the stored evidence for these two dates. Source coverage and ownership remain separate. Optional host functions `subscriptions(scope)` and `checks(scope)` supply local evidence. Report arguments cannot grant purchase eligibility.
- If either day contains an unassigned legacy package, the application returns unknown history coverage and withholds actionable reminders, confirmed deltas and purchase eligibility. Raw expiry remains visible. A package without an owner in the index may conservatively affect another profile on those dates. Only an explicit `session.register({date, attemptId, envelopeId})` with the exact old identifiers can link a verified package to this profile. It cannot replace a publication. Reports perform no registrations. The compatibility readers below retain their original coverage rules.
- After installing the local migrations through `0005_staging_guards.sql`, `stageEvidence` registers a sealed locator before staging any blocks. A new session can use `listEvidence` with `limit: 1` to find the latest registration, including a failed or unfinished run. Pages contain 1–20 references in reverse registration order. Keep the same scope, Beijing day and page size when passing `nextCursor`. New registrations appear on a fresh first page. The state of a listed attempt can change as a writer finishes.
- Stop local writers during an upgrade. Migration 0005 protects registered packages while they await confirmation. A second client cannot replace the manifest or other identity fields. Even an older writer must match the active revision when reserving a package, writing a block or marking it ready. If installation stops, complete the migration before resuming. Existing data stays in place and still requires verification.
- Use `readEvidence` to verify one package and check its candidate status. A complete package interrupted just before confirmation can be verified with `ready: false`. Only `recoverEvidence` or a retry with the exact original package can finish staging. Missing blocks require the original bytes. These operations leave the official winner alone. Account changes invalidate old references and cursors. Older unindexed attempts still require their original IDs and envelope fingerprints. An empty page leaves historical coverage unknown.
- Use `snapshotHistory(db, {scope, key, account, clock})` for local history access. Its `official`, `list`, `read`, `recover`, `stage` and `publish` methods check the live account and the last 30 Beijing calendar days, including today. The host supplies the clock, which defaults to `Date.now`. An expired day returns `expired` even if it has no entries. Start a new first page when switching from a low-level cursor. Existing references still work within the window. Keep low-level calls internal and stop old writers before switching over. They have no retention policy.
- For a local read-only comparison, call `compareSnapshotHistory(db, authority, {date})` in `src/snapshot-history-compare.mjs` with the same authority. Use today's Beijing date. The default compares today's published winner with yesterday's. An explicit earlier `baselineDate` can show observations across a gap. Neither registration order nor an earlier sample arriving late changes either publication.
- Use `view: "latest"` to inspect the newest verified attempt. An optional `reference` must still identify that attempt. Only same-day rounds sampled and finished strictly earlier may rule out a claim, for example when a renewal amount disappears. They never supply the prior price or add days to a streak. This internal check does not establish purchase eligibility.
- The comparison reads from the first page every time. Set `limit` to 1–20 per page. A missing publication, incomplete index, conflict, expired day, changed account or uncertain read returns a status without a report. A walk exceeding 64 registrations today or 24 MiB of encoded snapshots across the pair returns `partial`. Even on success, `coverage: "unknown"` leaves older unindexed packages unaccounted for.
- For the offline assessment, call `assessSnapshots(current, history, {scope, reportAt, view, historyCoverage, checks})` from `src/snapshot-assessment.mjs` with collector objects, an independent scope and epoch milliseconds. The default view is the supplied attempt. Use `view: "official"` for the first complete day record. Only a trusted, closed synthetic series should specify `historyCoverage: "confirmed"`. The default is `"unknown"`. Missing, expired and contradictory baselines still prevent a delta.
- `report.sourceCoverage` describes the request. Each game's `coverage` distinguishes an empty quote list from missing or partial evidence. Each entry's `price.deltaMinor` compares confirmed CNY listings for the same shop, edition, platform and terms. `totalDeltaMinor` requires tax and fees for both quotes. Gaps are separately labeled. A seller deadline can stand on its own.
- `ownership.game` records game-level evidence. A search can return `not_found`. A collection record, a subscription or a redeemed key cannot establish exact ownership of an entire bundle. See `ownership.relation` for the target. Only `eligibility.status === "eligible"` clears the synthetic check. Unknown eligibility always leaves `purchaseBlocked: true`.
- Use `checks` only for trusted local fixtures. Each record binds scope, observedAt, finishedAt, gameId, the normalized offer and an exclusive validUntil in epoch milliseconds. One coherent record must affirm exact non-ownership, tax and fee amounts and every region, platform, activation, license, renewal, promotion and prerequisite condition. See `test/snapshot-assessment.test.mjs` for examples. No live checkout is connected.
- The same history module exposes `assessSnapshotHistory(db, authority, {date, view})`. It pins the same publications and verifies all pages. Older packages may lack registrations, so history coverage remains unknown and this assessment withholds deltas and positive purchase decisions. Independently verified seller deadlines remain visible. The previous `compareSnapshotHistory` filters describe daily observations only.
- For a read-only inventory of the entire local database, use `previewSnapshotRetention(db, authority, {limit, cursor})`. Each page covers up to 100 entries and reports separate reference counts while counting each stored package once. Discard all subtotals and start over if the scan is interrupted or returns `restart_required`. This diagnostic scans metadata across accounts. It cannot verify ciphertext or authorize deletion. No records are removed.
- D1 checks the Beijing day when the first publication statement runs, even when the caller supplies a clock. A retry after midnight can confirm yesterday's committed reference. It cannot fill a missing day. If a revision change returns `unconfirmed`, retry with the same `previous` and `next`. The result is `already_active` only when that exact transition is still the latest one. Only the initial revision has a null predecessor.
- With Node 24 and the installed Wrangler development dependencies, run the following checks one at a time after `npm test`. Use an empty temporary directory and an isolated home for each command, with absolute paths to the scripts. The tests use synthetic data and temporary local D1 databases.
  - `node test/local/snapshot-migrations.mjs` checks both installation paths and upgrades of complete and interrupted writes.
  - `node test/local/snapshot-d1.mjs 524288` and `node test/local/snapshot-d1.mjs 262144` check staging, retries and readback.
  - `node test/local/snapshot-publication.mjs` checks competing clients, lost responses, account changes and reads after reopening.
  - `node test/local/snapshot-workerd.mjs` runs publication and cold readback inside separate local workerd instances.
  - `node test/local/snapshot-evidence.mjs` checks registration, paging and recovery with two D1 clients.
  - `node test/local/snapshot-evidence-workerd.mjs` reopens two rounds in a fresh local isolate.
  - `node test/local/snapshot-history-compare.mjs` verifies comparison through a second local D1 binding, with a synthetic prior-day publication.
  - `node test/local/snapshot-assessment.mjs` checks the three layers, unregistered packages, pagination and account isolation on local D1.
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
