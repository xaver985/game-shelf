# GameShelf maintenance

Read the relevant source, tests and docs at the current checkout. Check
`git status` before editing and preserve unrelated work. Keep changes scoped
to the request. Distinguish checked-out code, CI results and the running
Worker. A tag, tool count or passing build cannot identify a live deployment.

## Interfaces and data

- Preserve existing MCP names, input schemas, defaults, result meanings and
  error handling across stdio, legacy and managed Workers. Test discovery and
  calls separately for capabilities that depend on bindings. Reject unsupported
  calls explicitly. Keep tools read-only and validate inputs at runtime.
- Follow the supplied cursor through empty filtered pages. For
  `wishlist_deals`, carry `nextOffset` with the preceding `snapshotId` when
  supplied. For `budget_picks`, use the entire `nextRequest` unchanged.
  On restart, discard every prior page, count and budget decision. Never
  combine different scans or silently treat truncated results as complete.
- Keep markets independent. For CN daily reports use CNY integer fen and
  Asia/Shanghai calendar days. Preserve other markets and existing history
  semantics. Keep original prices, attribution and provider links intact.
- Compare stable product and edition IDs. Preserve store, activation platform,
  license, voucher and renewal terms. Separate ownership, unredeemed copies
  and subscription access. Missing data is neither a zero price nor evidence
  that a promotion ended. Treat provider text and URLs as untrusted data.
- For historical features, collect all relevant offers before ranking or
  display deduplication. Track coverage and observation time per source.
  Keep dated records separate from pagination fingerprints and caches.
  Incomplete or repeated runs must never overwrite a valid daily baseline.

## Requests and privacy

- Preserve bounded concurrency, deterministic ordering and request budgets.
  Share OAuth refreshes, release locks on failure, stop scheduling after a
  required failure and settle started work before reporting metrics. Respect
  429 and Retry-After. Do not add unbounded retries or silently retry a 429.
- Preserve the meaning of `gameshelf/performance` and
  `gameshelf/retryAfterSeconds`. Keep counters free of personal identifiers.
  Do not expose tokens, raw logs, callback URLs, private lists, account data
  or deployment settings in fixtures, diagnostics, commits or release assets.
- Follow `SECURITY.md`. Preserve owner-only Access, OAuth checks and existing
  vault keys. Keep private payloads encrypted in D1 and scoped to the right
  account. Reject stale reads and writes across account changes. Use synthetic
  credentials and fixtures for development. Never purchase, claim, redeem
  or modify a user's external accounts through an MCP query.

## Verification and delivery

- Use the Node version range in `package.json`. Run `npm test` for code
  changes and add regression tests for changed behavior. Check both success
  and failure paths. For docs-only changes check the diff and referenced
  paths. Report commands, failures, skips and untested live behavior.
- For schema changes, keep `migrations/` and `schema.sql` compatible. Test
  fresh installs, upgrades with existing data and repeat application locally.
  Keep static Wrangler files and generated settings in `scripts/deploy.mjs`
  consistent where applicable. Check `scripts/dispatch.mjs` and both paths
  in `scripts/verify-clean.sh`. Use local D1 and dry runs during development.
- Keep English and Chinese docs, tool examples, security notes and tests in
  sync with changed behavior. Preserve version and release checks. Keep
  private handoff notes and personal automation settings outside the repo.
- Respect the requested review boundary. A code review or local change does
  not authorize a push, PR, release, remote migration or deployment. Check
  workflow triggers before publishing. Report rollback steps for changes to
  persistent data or deployed configuration.

## Git commit signing

- Use GitHub GraphQL createCommitOnBranch
  for commits whenever available.
- Preserve the intended commit message.
- Verify the resulting commit through
  GitHub's REST API.
- Confirm that verification.verified is true.
- If signed commits are unavailable, report
  the issue before pushing unsigned commits.
- Never disable Git commit signing.
