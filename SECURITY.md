# Privacy and security

Allow only the owner in Cloudflare Access. Anyone admitted can use the same account. Treat the legacy static bearer token as equivalent access. Keep workers.dev, preview URLs and request URL logging disabled. Do not share OAuth callback URLs containing query strings.

The managed Worker stores configuration, ITAD credentials and two optional wishlist cache rows encrypted in D1. The cache contains Steam and ITAD game IDs and ranked offers. Expired rows are ignored and may remain encrypted until overwritten. Clearing the dedicated database also removes these rows. Keep the Worker secret VAULT_KEY separate and backed up. Local login stores plaintext in .local-token. Keep .env files and machine backups private. Requests send account identifiers or game IDs to the corresponding providers. Game titles and store links are third-party data.

For a security issue, use the repository's private vulnerability reporting feature if enabled. Otherwise contact the maintainer privately. Include version, runtime, and sanitized reproduction steps. Omit credentials, private lists, deployment hostnames, and raw logs. Revoke exposed credentials with the provider and restrict Access while investigating.
