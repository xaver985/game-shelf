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
