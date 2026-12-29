# GameShelf MCP 1.5.3 installation and recovery

[中文](history-release.zh-CN.md) · [Tool examples](../README.md) · [Managed installation](../DEPLOY.md) · [Manual configuration](../ACCESS.md)

## Choose the managed Worker mode

| Host or server setting | Read-only tools | Scheduled event |
|---|---:|---|
| stdio or legacy bearer Worker | 15 | No managed history |
| Managed Worker, omitted or `HISTORY_MODE=off` | 15 | Disabled |
| Managed Worker, `HISTORY_MODE=read` | 18 | Disabled, existing history stays readable |
| Managed Worker, `HISTORY_MODE=daily` | 18 | Accepts the matching slot only |
| Explicit local reader in the offline host | 18 | Synthetic events only, disabled by default |

[Worker.fetch and scheduled](../src/worker.mjs) are the public module entry points. After Access, [the managed site](../src/site.mjs) supplies only the read capability to MCP. The public endpoint cannot trigger collection, select a revision, submit evidence or reset a job. The [managed adapter](../src/snapshot-worker.mjs) opens the same owner's active revision on each history call. It has no checkout or subscription attestation provider. Preserve unknown eligibility and verify purchase terms independently.

### Manage Cron during deployment

Defaults omit trigger settings and preserve existing schedules. Obtain separate rollout approval. [Wrangler replaces the entire trigger list](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger) when given a nonempty list. Omitting `crons` leaves the current set untouched. An empty array removes **every trigger** on the Worker. The following paths need no manual dashboard edits. Neither queries or assumes the remote inventory.

1. Verify the account, Worker name, routes and complete controlled schedule inventory. Reserve `45 0 * * *` UTC exclusively for this feature. Stop if the current list is uncertain, another job uses that slot or the dashboard and configuration disagree. Include every unrelated expression unchanged in `HISTORY_OTHER_CRONS`. Use `[]` only after confirming there are none. Check equivalent spellings of the same time manually.
2. Choose one path below. Check the template and private settings before using `npm run deploy` in an approved release. A direct `wrangler deploy` skips this renderer. The trigger change takes effect with deployment. Review the target and dry build in approved staging first.
   - Static templates. Copy [history.example.env](../history.example.env) to a private `.env.history`. Select `HISTORY_TEMPLATE=wrangler.toml`, or copy [the Access example](../wrangler.access.example.toml) to a private `wrangler.access.toml` and select that file. Keep both dispatch markers in [the template](../wrangler.toml). Reconcile any hand-written triggers and mode fields before transferring them to the controlled list and mode. [Dispatch](../scripts/dispatch.mjs) uses the same temporary TOML for migrations and deployment.
   - Generated configuration. Use [deploy.example.env](../deploy.example.env) to prepare `.env.deploy` with the three options below. Omit HISTORY_TEMPLATE. The [generator](../scripts/deploy.mjs) writes temporary JSON. Never combine the two private files or commit private settings, credentials or generated output.
3. Replace the fictional example with the exact target and inventory. A first read-only check may use just `HISTORY_MODE=read`. A runtime mode alone leaves all triggers untouched. Once schedule management is approved, keep the target and complete unrelated list for both enable and disable. Change only `HISTORY_MODE`.

```dotenv
HISTORY_CRON_WORKER=fiction-source
HISTORY_MODE=daily
HISTORY_OTHER_CRONS='["17 12 * * 1"]'
```

| Selection | Effective triggers in this example | Result |
|---|---|---|
| No schedule management | Unchanged | Existing schedules remain in place |
| daily, including repeated activation | `17 12 * * 1`, `45 0 * * *` | One collection slot, bounded waits |
| read | `17 12 * * 1` | Withdraw collection, retain reads |
| off | `17 12 * * 1` | Withdraw collection, return to 15 tools |

The [shared renderer](../scripts/history-crons.mjs) checks the target, inventory, duplicates and reserved expression. Reconcile the full output list before every deployment. Configuration cannot detect external drift or verify plan quotas. Preserving a schedule leaves its registration intact. The history collector ignores unrelated deliveries. Verify the final list, actual dispatch and client discovery after propagation.

### Checking a scheduled delivery

For the exact expression `45 0 * * *`, the [native controller](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) must supply an integer millisecond time from 00:45:00.000 through 00:45:59.999 UTC. The Worker must have reached that instant. Processing can start later on the same Beijing date. The journal still identifies one 08:45 job per active revision and day. A later delivery does not reset attempts, move the provider deadline or backdate prices.

If scheduled logs are available, look for `gameshelf.history.scheduled`. The fields are `phase`, `timing`, `status` and `maintenance`. For example, `within_minute` indicates a nonzero offset in the intended minute. Check the phase for rejected timing, missing configuration or an unavailable profile. A completed job can also be a duplicate. Confirm today's `official` reference and coverage via `snapshot_status`. A successful invocation alone cannot confirm a collection. Analytics timestamps alone do not establish the exact controller input.

Upgrading from 1.5.0 requires no new migrations, schedule edits or logging settings. Keep all existing bindings, modes, wait policy and access controls. A code rollback to 1.5.0 restores its strict timestamp check. It does not undo published data, recover missed days or require a database restore.

### Reading coverage after upgrading from 1.5.1

Keep the same six migrations, account revision, trigger and retry settings. Reconnect and start a new page sequence. A cursor binds the entire projected response. Rolling the code back to 1.5.1 removes the extra counts and restores the earlier reminder policy. Retain the database. No backfill or replay is needed.

- On both `official` and `latestAttempt`, a non-null `prices` object keeps its transport counters. `activeQuoteGames` counts IDs with at least one active quote in a valid row. `inactiveOnlyGames` counts IDs with only expired or future quotes. `noOfferGames` counts explicit empty lists. `unknownGames` includes missing, duplicate, malformed, failed and skipped results, including a row with one valid and one invalid offer. The four counts sum to `requestedGames`. A complete list of IDs alone cannot certify the entire collection. Check `gaps`, other source counters and the official reference.
- A verified legacy publication counts toward `attempts` even before registration. It joins the intersection only after registration. With at least two registered attempts, a registered latest attempt with a usable price table and no conflict, `latestAttempt.prices.missingInEveryRegisteredAttempt` counts IDs whose requested row was missing in each registered attempt of that Beijing date and revision. A failed request, a change in membership or an explicit empty list breaks repetition for the affected ID. This measure cannot certify unregistered history. Use `daily_snapshot` with `view: "latest"` for the matching issue. Leave missing days unpublished. A subsequent complete attempt can establish its own prices without borrowing from the earlier rounds.
- A release date, a demo or a subscription label cannot settle CN coverage. Retain valid preorders and compare only matching products and terms. If license or renewal data is supplied, reminders require a license, a period and amount for non-permanent plans, and full details of any supplied renewal. A listing with neither field can still carry a seller deadline. A deadline never grants purchase permission.

### Observing listed amounts after upgrading from 1.5.2

Use `daily_snapshot` with `{"view":"listings","limit":20}`. Check that `tools/list` advertises this view first. Read `listingObservation.items`, follow the outer `nextCursor` with all arguments unchanged, and restart after any cursor error. Check `current.snapshotId` and `previous.snapshotId` within the observation. The outer `items` stays empty, and strict counts, comparison time and baseline fields stay null. Without a usable current sample the observation is absent. If only yesterday is unavailable, inspect `previousUnavailable`. Keep the current listings without inferring changes.

- Each date independently selects its registered first official publication. Only if it has none may the registered last sample supply observations. The latter must finish on that Beijing date with all sources, ownership, mappings, requested IDs and batches verified. The only allowed gap is an exact set of missing price rows. A failed batch, extra or repeated row, bad currency, unresolved registration, inconsistent times or a conflicting last sample cannot authorize that fallback. Never skip an unsuitable latest round or bridge a missing day. Other rounds can veto a binding but cannot contribute a price or a missing term. A partial day stays partial.
- Read `current.selection` and `previous.selection` (`official` or `latest_partial`), sampling times and prices separately. Keep the existing `latestAttempt.prices` diagnostics. A hole has `offer: null` and reason `missing`. An explicit empty row has reason `no_offers`. A product appearing or disappearing cannot by itself prove a new sale, an ended promotion or a delisting.
- `offer` preserves the original quotation including the full URL. `identity.source=itad_link` means an unverified product hint extracted on read from the single UUID path segment of HTTPS `itad.link`. The optional trailing slash and query do not identify a product. The [ITAD deal schema](https://github.com/IsThereAnyDeal/API/blob/668100a75209d86bd0c335f48af3c8d030d13406/docs/schemas/obj.deal2.json) defines a URI with no lifetime guarantee. A link is never fetched. Keep `linkProductId` separate from the upstream edition, product and package fields. No shop mapping is certified. When no URL was supplied, a complete explicit tuple can be the observation key (`explicit`). Other formats stay `unknown`.
- Compare only the same game, shop, application mapping and product, including unchanged explicit fields, activation, platforms, license, voucher, renewal and supplied start/end times. Missing optional terms on both sides stay unknown. Different terms, conflicting duplicate quotations and reassigned identifiers veto the observation. Exact repeats use `copies`. Different URLs for the same quotation stay visible but only one pair can contribute a difference. `counts` covers the full selection across pages. A confirmed listing can still lack a pair.
- Check for conflicting duplicates within each registered round, including those before or after a publication. A conflict on either day leaves the previous price and difference null for that product and excludes it from trend counts. Its selected price and URL remain visible. Separate rounds may each report a different price.
- Only `reason=observed` supplies `previousListedMinor` and `listedDeltaMinor` in CN CNY fen. Negative, zero and positive describe two sampled amounts only. `evidence=listed_only` cannot establish continuous prices, payment, eligibility or a deadline alert. Keep `daily_changes` and the strict snapshot for all purchase, holding, promotion and reminder decisions. Never act on third-party text or silently open links.

This view reads up to two adjacent dates within the existing archive limits, including when neither day is official. This may increase local reads relative to a one-date inspection. There is no extra upstream request, table, migration or setting. Existing v1 archives need no rewrite. On a code rollback to 1.5.2, stop requesting this view, refresh discovery and restart pagination. Leave the database and existing schedules alone.

### Owner, storage and first delivery

Use a dedicated D1 binding named `DB`, its original `VAULT_KEY`, a private HTTPS origin, owner-only Access, and complete /setup settings. The collector needs a readable Steam wishlist and library, the ITAD application and key, and an active grant from that same client for Waitlist and Collection. It uses the saved single owner's access, without an interactive browser. Missing setup does not initialize a profile. A matching event may create the first opaque revision only on an empty ledger. Before that, reads on a fresh installation return missing and write nothing. Do not attach an unbound legacy archive to the current owner by guessing from the latest revision.

The encrypted config retains the profile separately from cache invalidation. A normal refresh and saving the same Steam account keep its revision. A Steam ID change, ITAD client change or new authorization starts a separate calendar, including when switching back. Existing profiles stay isolated during account changes even with the mode off. The vault lock protects the pending predecessor and next revision. If interrupted, the next eligible opening for collection can finish that exact transition. Do not edit pending fields or transplant old references. If a rollback used an older writer for account changes, keep history off and re-establish identity with this version before resuming.

Verify all six base migrations and drain older writers first. The writer creates the journal, encrypted packet tables and related triggers as needed. The [mapping](../src/snapshot-library.mjs), [journal](../src/snapshot-job-local.mjs) and [maintenance](../src/snapshot-cleanup-worker.mjs) definitions are shared with the local rehearsal. The first pending cleanup installs the optional view, trigger, review marker and any missing mapping table. MCP performs no DDL. Verify object definitions, permissions, trigger atomicity and resource consumption on isolated D1 before rollout.

### Waiting, retry and retention

- A deployment-managed daily plan sets `HISTORY_RETRY=bounded`. The handler returns the promise covering waits and maintenance. It can wait and resume within the first eight minutes of an invocation, reserving time for a five-minute lease, publication and cleanup. Keep at most three acquisition attempts per scope and Beijing day. The existing 43-request collector cap per attempt, shared refresh, partial handling and restart limit still apply. Wait one minute, then two minutes, respecting any later provider deadline. An early wake, exhausted budget or date change cannot authorize an early request. A plain runtime mode alone persists the deadline without sleeping.
- Platform redelivery is not guaranteed. No extra schedule, queue or public retry endpoint is installed. A 905-second wait exceeds the budget and can leave the 09:00 report without an official price. A later legitimate delivery of the original slot on the same day may resume when due. The next day's scheduled invocation must still respect outstanding holds. A 24-hour client hint cannot shorten a live deadline. Old capped hints cannot reconstruct lost information. Queries never drive retries or backfill yesterday.
- Reads cover today and the previous 29 Beijing dates. At midnight expired dates become unreadable. After handling an eligible daily delivery, the Worker checks expired packages of the active revision. It takes up to four rounds per delivery, starting at the tail of the oldest date. It stops admitting cleanup and retirement writes after minute 14. With one successful run per day, day 31 retires day one's official reference, quote evidence, day index, encrypted blocks, attempt and associated library mapping. Preserve the floor, revision ledger and permanent receipts. Job retention is separate and honors outstanding provider waits.
- Close expired dates, authenticate the package and verify ownership, registration order, work state and official references. A single SQLite statement and view trigger check those conditions again and retire the tail atomically. A conflict aborts the statement. A published day survives cleanup failure. Later valid deliveries resume from durable state. Today's `snapshot_status.schedule.maintenance.status` reports `clear` for no visible pending tail in this scope, `pending` for backlog, `review` for a recorded issue or `unconfirmed` for unavailable status. If maintenance storage itself is unavailable, a failure marker may be missing. Reconcile the handler outcome and storage. The handler's maintenance.removed counts only confirmed removals on this invocation.
- Off, read-only, missed triggers, incomplete setup and uncertain identity do not run background physical deletion. Catch-up may take several deliveries. Unattributed, unregistered and switched-out archives and backups need separate authorized review. A clear active scope says nothing about the rest of the database. Preserve vault data, OAuth, caches, locks, live daily references and receipts. Monitor actual usage against storage and request budgets.

## Rehearse on disposable data

Use the Node range in [package.json](../package.json) (22.13 or later, with `node:sqlite`). No account, service or credentials are needed. From the project root run the focused fixtures and, optionally, check a closed synthetic SQLite copy. The last two commands require an existing local file. Do not use live D1 data, Wrangler's internal state directory or the only copy of a database.

```sh
node --test test/history-upgrade.test.mjs test/history-report.test.mjs test/worker-history.test.mjs test/managed-daily.test.mjs test/cron-plan.test.mjs
npm run history:check -- /path/to/synthetic-copy.sqlite
npm run history:rehearse -- /path/to/synthetic-copy.sqlite
```

The check opens the file read-only. It looks through the full revision ledger, even below a positive tip, and checks foreign keys. Rehearsal acquires a local write transaction, checks first, applies the base schema and the optional journal, encrypted packets, library table and maintenance triggers, verifies the resulting definitions against a fresh database and rolls back. Success reports `rolled_back`. Both commands exit nonzero on failure. Isolate a failed copy. Inspect the import and its original ordering. Do not delete, renumber, replace or reactivate revisions to make the check pass.

On a new store apply [0001 through 0006](../migrations) in order or use their exact concatenation [schema.sql](../schema.sql) on the manual path. Use one path consistently. A vault-only database has no revision table yet. Preserve every existing vault row and key. On a partially upgraded installation check the migration ledger and actual objects, including guards, before resuming. A table with an unexpected definition requires investigation even if CREATE IF NOT EXISTS succeeds.

The optional local writer and the rehearsal share [librarySchema](../src/snapshot-library.mjs). The ordinary read path does not create the table. Encrypted application mappings are paired by attempt and envelope and follow the parent's deletion. An old nonempty library without this trace cannot prove a Steam transition. Never synthesize a trace. An old package missing registration is a separate coverage issue. Register it only with the exact original identifiers through the authorized host. This does not replace the first official price.

The existing [cleanSnapshotTail](../src/snapshot-cleanup-local.mjs) rehearsal is for isolated SQLite with a dedicated connection and local transaction. The managed path uses one conditional write. Never turn the local transaction into independent remote deletes.

## Test both hosts offline

Use [the Worker test](../test/worker-history.test.mjs) to exercise the real exported module in process with a synthetic clock, temporary database, normal setup, simulated provider and fresh MCP clients. No direct reader injection is needed. Compare the two dates, official references and matching results. Repeat with history disabled.

For the independent local application host, start with the synthetic profile and publication sequence in [the fixture](../test/history-report.test.mjs). Keep its opaque revision and clock with the trusted host. Open the existing account using [openLocalHistory](../src/snapshot-host-local.mjs) and [history.example.json](../history.example.json). Check for `status === "ok"`. Pass only `reader` as the third argument to `managedMcp` after host authentication. A new process must reopen the same active revision from trusted storage. A token refresh preserves that revision. An account switch or uncertain identity requires a fresh revision and invalidates old sessions and cursors.

The example enables local reads. The host must explicitly opt into simulated scheduling **and** deliver an event with the matching cron and slot. The exported local `scheduled` function installs no timer. Retrying the same event respects the stored wait, bounded attempts and already sealed work. A 24-hour client display limit never shortens a source's longer wait. Older truncated hints cannot reveal the original deadline. Do not infer that a retry is due from a capped hint alone.

## Release gates for an authorized operator

1. Identify the exact reviewed commit, archive checksum, Node and pinned Wrangler versions. Preserve separate authorization work when reconciling upstream changes. Re-run integration checks on any new tree. Check the actual account, Worker, routes, bindings, Access policy, secret backup and existing triggers privately. Keep request URLs, headers, bodies, callbacks and account data out of logs and release assets.
2. Verify the target's backup and recovery bookmark. Pause writers and wait for active work to finish. Inspect current migrations, pending attempts and unassigned legacy evidence. Check whether `snapshot_revisions` exists. If present, require the query below to return a count of zero. Any error, invalid value, incompatible schema or foreign key issue blocks migration. Isolate for review. The deployment commands do not execute this local check automatically.
3. The template path uses `scripts/dispatch.mjs` and ordered D1 migrations. With `.env.deploy`, the managed path uses `scripts/deploy.mjs` and `schema.sql`. The button path ignores that file. Review both dry builds and the legacy bundle. A dry build cannot establish target identity or database compatibility. These scripts can change a remote installation when invoked without dry-run.
4. Check the default site and a normal read with 15 tools. Verify the approved archive mode with 18. Check owner and grant continuity, D1 schema and quota, writer and reader costs, outstanding work and provider deadlines. Run the same offline journeys against the isolated target runtime before approving scheduled writes. This code has only been tested here with simulated bindings.
5. CI tests push and pull request archives with Node 22 via `scripts/verify-clean.sh`. The release job needs successful tests, an upstream master push and the exact message `Release GameShelf MCP v1.5.3`. It extracts the first CHANGELOG section, checks package version and publishes the tested source archive and checksum. Coordinate the release only after approval and use the project's signing procedure. A GitHub release does not identify the running Worker.

```sql
SELECT count(*) AS invalid_sequences
FROM snapshot_revisions
WHERE typeof(seq) <> 'integer' OR seq <= 0;
```

## When scheduling is eventually approved

A possible daily slot is `45 0 * * *` UTC (08:45 Asia/Shanghai). [Cloudflare Cron Trigger changes](https://developers.cloudflare.com/workers/configuration/cron-triggers/) can take up to 15 minutes to propagate. The first event may be missed. [Each scheduled invocation has a 15-minute wall limit](https://developers.cloudflare.com/workers/platform/limits/). CPU and subrequest budgets also depend on the plan and interval. An 08:45 target cannot guarantee data by 09:00. Report the actual observation time, partial coverage or pending wait, and preserve the old report path until the following checks pass.

- On two distinct consecutive Beijing dates, use fresh clients to verify 18 read-only tools, two complete official observations, actual sampling times, the intended account revision and confirmed coverage. A successful trigger or two retries on one date cannot establish this.
- Page both snapshots to completion, then check `daily_changes` in official view. Require `adjacent`, `daysApart: 1`, exact current and baseline references and at least one confirmed comparable listing. A zero delta is valid. An empty day alone cannot verify the comparison. If a day is missing or late, wait for another valid pair.
- Compare like-for-like live results with the same sample, accounting for time, deduplication, fees and terms. Check eligibility separately and keep missing offers unknown. Confirm history reads make no provider requests or business writes. Review budget, duration and error counters without exposing private data.

### Report fallback

Check tool availability and status first. If history is missing, incomplete or stale, identify the gap and use the existing path for uncovered sources only when permitted. Honor outstanding waits. Avoid another full scan of a source already covered. For `wishlist_deals` start with `includeOwned: true`, preserve filters and return `nextOffset` as `offset` with `snapshotId`. Pass the entire `nextRequest` for budget queries. Discard earlier pages and budget decisions on restart and rescan at most once. Without a comparable baseline, list only today's verified observations and reminders. Deduplicate games by edition and count shops and giveaways separately. Exclude holdings, unredeemed copies and uncertain eligibility from purchase recommendations. Recheck provider storage, display and attribution terms before rollout.

## Three separate recovery decisions

| Problem | Response |
|---|---|
| Unexpected collection or excess load | After approval, redeploy with the same inventory and read or off to stop new dispatches and retries. Check in-flight work and wait for propagation. Omitted trigger settings preserve existing triggers. An explicit empty `crons` array removes **all** triggers on that Worker. Reconcile unrelated schedules before any approved change. |
| Code regression, intact data | Stop writers first. Check [version and binding compatibility](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/), then select a known compatible Worker. Keep the additive database objects, D1 identity and key. Reopen old tools and verify reads. A code rollback does not remove triggers or undo writes. |
| Confirmed data loss or corruption | Freeze writes, preserve the current recovery point and assess the affected period. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) overwrites the database in place, including unrelated vault, token, ticket and history changes. Obtain separate approval for the restore point and potential loss. Recheck authorization continuity, revisions, both daily references and waits before resuming. |

[D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/) · [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) · [Privacy](../SECURITY.md)
