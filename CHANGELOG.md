# GameShelf MCP 1.5.3

### English

- Opt into `daily_snapshot` with `view=listings` to observe same-product CN listed amounts on adjacent Beijing dates. Keep distinct products at the same store separate. Compare only matching, consistent evidence.
- Isolate exact missing price rows in otherwise verified last attempts when no official sample exists. Preserve partial coverage, strict comparisons, holding and purchase checks, and reminder rules. No extra provider requests or migrations.

### 中文

- `daily_snapshot` 新增可选 `view=listings`，分别观察同一商店下不同商品在相邻北京自然日的国区标价。仅在商品可配对且证据一致时提供观察差额。
- 无正式样本时，可以隔离已核验末轮中明确缺行的游戏。保留部分覆盖状态、严格比较、持有与购买判断及提醒限制。无需增加上游请求或数据迁移。

# GameShelf MCP 1.5.2

### English

- Show active, inactive, explicitly empty and uncertain price coverage separately. The latest attempt identifies missing rows shared by every registered attempt that day. Repeated gaps stay unknown and cannot publish a daily record.
- Keep a quoted plan visible while withholding its expiry reminder if the supplied license or renewal details are incomplete. Leave other listings independent. No additional provider requests, migrations or trigger changes.

### 中文

- 按游戏区分采样时有有效报价、仅有非活动报价、明确空报价和覆盖未知。末轮可核对当天每个已登记轮次都缺行的游戏。反复缺行仍按未知处理，不能发布正式日价。
- 明示许可或续费条件却缺少必要信息时，保留报价，暂停该项到期提醒。其他报价独立判断。无需增加上游请求、数据库迁移或调整触发器。

# GameShelf MCP 1.5.1

### English

- Accept native `45 0 * * *` deliveries scheduled anywhere in the 00:45 UTC minute. Keep one job per account revision and Beijing date. Reject future timestamps, other minutes and stale dates.
- Emit a fixed set of scheduled outcome fields to distinguish admission, setup, collection and maintenance. Check `snapshot_status` for actual publication. No configuration, schema or MCP contract changes.

### 中文

- 接受原生 `45 0 * * *` 事件在 UTC 00:45 这一分钟内的秒和毫秒偏移。同一账户修订和北京自然日共用一个任务，拒绝尚未到点、偏离该分钟或已经跨日的事件。
- 定时入口仅输出固定字段，区分时间校验、设置、采集和维护阶段。用 `snapshot_status` 核实是否正式发布。配置、数据库结构和 MCP 工具接口保持不变。

# GameShelf MCP 1.5.0

### English

- A managed site can add three read-only MCP tools to the original 15 with `HISTORY_MODE=read` or `daily`. Use `snapshot_status` to check readiness, `daily_snapshot` for a dated inventory and `daily_changes` for comparison and expiry reminders. Default, legacy and stdio clients keep their 15 tools.
- Keep the first complete publication for each account revision and Beijing day. Preserve later observations separately. The window spans 30 Beijing dates. Paid ITAD CN offers use integer CNY fen. Report missing quotes, uncertain terms, ownership and purchase eligibility separately.
- The Worker now exports a scheduled handler. Only `daily` admits the matching event. Deployments leave schedules untouched by default. A reviewed list can manage just the 08:45 Beijing slot across both templates and generated settings. Eligible daily deliveries retire verified expired packages. Managed scheduling enables bounded recovery. Provider waits can exceed the 24-hour client hint. Re-delivery reuses durable attempts. A fresh grant or account switch retires the previous revision.
- See the [upgrade and recovery guide](docs/history-release.md) before changing an existing installation. Rehearse on an isolated SQLite copy. Preserve the vault key, review imported revision sequences and expect unknown attribution for older nonempty libraries without mapping evidence. OAuth lifetimes and permissions are unchanged.

### 中文

- 原 15 个工具保持兼容。托管站点设置 `HISTORY_MODE=read` 或 `daily` 后增加三个只读工具。`snapshot_status` 查看采集状态，`daily_snapshot` 查询指定日期，`daily_changes` 比较两日并列出临期提醒。默认 Worker、旧版传输和 stdio 仍为 15 个工具。
- 按账户修订和北京时间保存首次完整发布的日价，后续采样独立保留。可查询含今天在内的 30 个北京自然日。ITAD 国区付费报价用 CNY 整数分。区分报价缺失、条件不明、持有和购买资格。
- Worker 新增定时处理器。仅 `daily` 模式接收匹配事件，默认不改已有 Cron。两份模板和生成配置可按核对后的清单管理北京时间 08:45 采集，开启有界恢复。有效日采集自动回收已确认的过期历史包。重投复用已保存的任务状态，实际等待可超过客户端 24 小时提示上限。换号或重新授权会隔离旧修订。
- 升级前阅读[升级与恢复指南](docs/history-release.zh-CN.md)，在隔离的 SQLite 副本中预检导入的修订序号。保留原保险库密钥。旧非空库缺少应用轨迹时，持有变化归因可能未知。OAuth 有效期和授权范围保持原样。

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
