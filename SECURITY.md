# Privacy and security

Allow only the owner in Cloudflare Access. Anyone admitted can use the same account. Treat the legacy static bearer token as equivalent access. Keep workers.dev, preview URLs and request URL logging disabled. Do not share OAuth callback URLs containing query strings.

The managed Worker stores configuration, ITAD credentials and three optional cache rows encrypted in D1. The cache contains Steam and ITAD game IDs, ranked offers and public game metadata. Expired rows are ignored and may remain encrypted until overwritten. Clearing the dedicated database also removes these rows. Keep the Worker secret VAULT_KEY separate and backed up. Local login stores plaintext in .local-token. Keep .env files and machine backups private. Requests send account identifiers or game IDs to the corresponding providers. Title searches, including ownership checks by name, send the query and regional store preference to the public Steam store and the query to ITAD. For recognized Chinese titles, both providers may also receive one English alias from the local list. The Steam store search receives no API keys or account IDs. The managed setup language is stored in a host-only cookie. Game titles and store links are third-party data.

For a security issue, use the repository's private vulnerability reporting feature if enabled. Otherwise contact the maintainer privately. Include version, runtime, and sanitized reproduction steps. Omit credentials, private lists, deployment hostnames, and raw logs. Revoke exposed credentials with the provider and restrict Access while investigating.

## Optional daily history

The managed archive may contain private wishlist and library observations. The optional scheduled handler runs as the configured single owner without an interactive Access session. Keep the deployment and D1 isolated to that owner. Only `HISTORY_MODE=daily` accepts collection events. Schedule metadata and dates are visible to database operators. Private packets, library mappings and the profile configuration are encrypted. Keep its encryption key, account revision, database, temporary packets and backups under owner control. Bind only the active session's read capability after authentication. Never accept account selection, collection or cleanup over MCP. Eligible daily deliveries retire verified expired records of the active revision. The 30-date read window can precede deletion. Review detached archives and outstanding cleanup separately. Backups and permanent receipts remain. A missing library trace cannot establish a change in access. See [retention and recovery](docs/history-release.md).

托管历史可能包含私人愿望单和库记录。定时处理器使用已配置的单一所有者身份，不依赖交互式 Access 会话。每位所有者应独享实例和 D1。仅 `HISTORY_MODE=daily` 接受采集事件。数据库维护者可以看到任务元数据和日期。私人数据包、库映射和账户配置加密保存。请妥善保管密钥、账户修订、数据库、临时包和备份。只在认证后绑定当前会话的读取能力。MCP 不接受选账号、采集或清理操作。有效采集会清理当前修订已确认的过期记录。30 日拒读可能先于实际删除。已切离的历史与积压须单独核查，备份和永久回执仍保留。缺少库轨迹时不能据此认定持有变化。参阅[保留与恢复](docs/history-release.zh-CN.md)。

The optional listing view derives product hints from archived URLs in memory. Preserve all tracking parameters for attribution, keep the data private and treat it as untrusted. The Worker does not follow those links or use them as proof of a merchant's identity or permission to buy.

可选标价视图在内存中从归档链接派生商品线索。保留全部原始归因参数，按私人数据保管并视为不可信输入。Worker 不跟随这些链接，也不会据此认定商家身份或购买资格。
