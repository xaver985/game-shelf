# GameShelf MCP 1.4.1

- Fixed a race between ITAD token refresh and a failed lookup. If a required lookup fails, GameShelf stops scheduling new work, finishes any token exchange and releases the lock before returning the first error. A late 401 no longer triggers a retry after a required request hits a rate limit.
- ITAD rate limits now include a wait time when the provider supplies a valid `Retry-After`. Clients can read it in the error text or in `result._meta["gameshelf/retryAfterSeconds"]`. The hint is capped at 24 hours. GameShelf leaves the decision to retry to the client.
- Performance counters now include all requests that started before the failure. Optional data such as store lows can still be unavailable without interrupting a price comparison.

All 15 read-only tools keep their existing inputs and pagination. Existing D1 data, vault keys and OAuth permissions carry over. No new dependencies or setup steps are required.

# GameShelf MCP 1.4.0

- Compare up to two markets at once. Wishlist batches and metadata checks can start the next request as soon as either slot is free. Result order and pagination stay stable.
- Parallel ITAD list reads share an access token lookup and a single refresh when the same token is rejected. Retries still count toward the wishlist request budget.
- Inspect per-call timing, request attempts, retries and cache use in `result._meta["gameshelf/performance"]` or with `npm run smoke -- --metrics`. GameShelf stores no performance history and includes no game or account identifiers in the counters.
- Separated tool definitions, the ITAD client, request scheduling and wishlist processing. The 15 read-only tools retain their names and input schemas.

Existing D1 data, vault keys and OAuth permissions carry over. No new dependencies or setup steps are required.

# GameShelf MCP 1.3.1

- Budget plans check that the ranked offers still match between pages. Use `nextRequest` unchanged. If `restartRequired` is true, discard earlier picks and start again with the original budget. Combined wishlists can also pass `snapshotId` with `nextOffset`.
- Recheck expiry after slow lookups, break price ties consistently and count only individually affordable games in budget results.
- Keep usable giveaways, store lows, subscriptions and game details when individual records are malformed. Preserve known Steam playtime and copy counts, and flag incomplete data and invalid cross-store IDs.
- Reuse equivalent seller and DRM filters, shorten optional lookups and avoid unnecessary requests during setup checks.

Refresh the tool list after upgrading. All 15 tools remain read-only. Existing D1 data, vault keys and OAuth permissions carry over. No new dependencies are required.

# GameShelf MCP 1.3.0

- Find current giveaways with `giveaways`. Check the original link for eligibility, regional restrictions and the deadline.
- Check subscription listings and individual store lows in `game_details`. Batch store lows in `steam_prices` with `includeStoreLows`.
- Filter offers by seller, activation platform and time left before comparing prices.
- Check for unredeemed copies alongside ownership and see two weeks of recent Steam activity in your library and stats.
- Choose how `budget_picks` spends your budget. The default maximizes the game count. Alternatives prioritize discount, historical low or expiry.
- Reuse public game metadata for up to one hour. This release also centralizes setup translations and versioning, checks provider responses and extends diagnostics and live smoke tests.

Refresh your MCP client's tools to discover all 15 read-only tools. The existing D1 schema, vault key and OAuth permissions still work. No new runtime dependencies.

# GameShelf MCP 1.2.1

- `price_history` sends the ITAD `since` parameter in whole UTC seconds to avoid HTTP 400. Results still use the exact requested window. An upstream error stays visible instead of being counted as an empty history.
- `search_games` and `check_ownership` recognize common Chinese names such as 星露谷物语 and 星露谷物語. They handle title brackets and full-width digits, then try one English alias if needed. The [alias list](https://github.com/xaver985/game-shelf/blob/v1.2.1/src/title-aliases.mjs) covers 45 titles, including the Stardew Valley soundtrack. Matches are merged by ID and checked for ownership separately.
- Added regression tests for history formatting, date cutoffs, Chinese matches and separate editions. `npm run smoke -- --research` checks both fixes with your ITAD key.

The same 14 tools, D1 database, vault key and read permissions work after the upgrade.

# GameShelf MCP 1.2.0

- Search by title across ITAD and the regional Steam store with `search_games`. Use a name or Steam IDs in `check_ownership`. Each edition has its own result.
- Compare monthly price ranges and same-store price drop frequency with `price_history`. Currencies stay separate.
- Filter wishlist deals by game type, review score, release year and genre. Exclude DLC, soundtracks and demos individually or request base games only.
- Inspect Steam playtime and a configurable backlog with `library_stats`. Plan a set of unowned wishlist games in one currency with `budget_picks`.
- Switch the managed setup page, connection checks and authorization messages between Chinese and English.

Refresh your MCP client to discover all 14 read-only tools. The existing D1 database, vault key and OAuth scopes still work. Title queries go to both ITAD and the Steam store.

# GameShelf MCP 1.1.1

- Reject unknown deployment arguments before running Wrangler, including on the managed and button paths. Help and dry runs never apply migrations.
- Batch Steam lookups and regional price requests with bounded concurrency. The largest offline wishlist fixture now uses 40 external calls on its first page and 10 on a cached next page, down from 130 per page.
- Reuse confirmed mappings for up to six hours and ranked prices for up to a minute in stdio and managed mode. Each page still reads the current personal lists. The managed Worker encrypts the two cache entries in the existing vault.
- Filter expired or malformed offers consistently. Count missing prices before user filters and compare game UUIDs case-insensitively.
- Let concurrent managed OAuth requests wait for a rotation and reuse the refreshed token.

Upgrade with the existing D1 database and VAULT_KEY. No schema migration or new credential is needed.

# GameShelf MCP 1.1.0

Deploy a private Worker from the [mobile setup guide](DEPLOY.md). The managed template requests its D1 binding and applies migrations before publishing. Configure owner-only Access, Managed OAuth, and a custom hostname separately.

- Guided setup checks Access, vault key format and D1 readability.
- Existing 32-byte base64 keys still work. Retain your database and key when upgrading. The button is intended for new installs.
- Local users should copy local.example.env to .env. The legacy bearer configuration moved to wrangler.legacy.toml. Existing .env.deploy installations can keep using npm run deploy.

# GameShelf MCP 1.0.0

A read-only Steam and IsThereAnyDeal assistant for a single owner. Run locally over stdio or deploy a private Cloudflare Worker.

- Browse a Steam library and public wishlist, ITAD Collection, categories and copies.
- Check ownership, inspect reviews and compare regional offers with historical lows.
- Merge Steam and ITAD wishlists, filter by budget and discount, and exclude known purchases.
- Configure the managed Worker on mobile with Cloudflare Access, a D1 vault and ITAD OAuth.

## Installation and upgrades

See [English](README.md) or [中文](README.zh-CN.md). Bring your own Steam and ITAD credentials. Existing 0.9.0 users can retain their D1 database and VAULT_KEY. Refresh the MCP tool list if fewer than ten tools appear. The two wishlist tools use different pagination semantics.

Verify the downloaded gameshelf-source.zip against SHA256SUMS before extracting. Run npm test in the extracted directory with Node 22.13+ and Google Chrome on Linux.

## Limits

Prices and availability may change between pages. Missing matches and private or incomplete libraries can obscure ownership. Historical price signals describe price only. The managed deployment shares one vault across everyone allowed by Access. Keep it private.
