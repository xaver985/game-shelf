# GameShelf MCP 1.2.0

供个人自托管的只读游戏查询工具。数据来自 Steam 和 [IsThereAnyDeal](https://isthereanydeal.com/)。项目与 ITAD、Valve 均无官方关联。

[下载最新版](https://github.com/xaver985/game-shelf/releases/latest) · [查看测试结果](https://github.com/xaver985/game-shelf/actions/workflows/test.yml)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

首次部署请先看[手机图文指南](DEPLOY.zh-CN.md)。按钮会创建 Worker 并初始化 D1。请自行设置 Access 和自定义域名。升级已有服务请沿用原数据库和密钥。

## 示例

- 我的愿望单里有哪些游戏降价超过一半，国区价格不超过 80 元？排除已拥有的游戏，列出购买平台和到期时间。
- 查询《传送门 2》的评分、国区现价和历史最低价。
- 我有《星露谷物语》吗？如果搜到同名版本，分别告诉我 Steam 和 ITAD 的记录。
- 过去半年《传送门 2》在 Steam 国区降价了多少次？最近一次是哪天？
- 用 100 元从愿望单里尽量多选几款 Steam 好评率至少 85% 的 RPG，只要游戏本体。
- 我有多少款 Steam 游戏玩了不到两小时？把零分钟和时长未知的分开统计。

[版本说明](CHANGELOG.md) · [部署说明](ACCESS.md) · [隐私和问题报告](SECURITY.md)

## 按名称搜索与查重

刷新 MCP 工具列表后应看到 14 个只读工具。下表中的 JSON 可直接作为工具参数。

| 工具 | 参数示例 | 结果 |
| --- | --- | --- |
| `search_games` | `{"query":"星露谷物语","country":"CN","limit":5}` | 搜索 ITAD 和区域 Steam 商店，返回 ITAD ID、Steam App ID 及当地有有效报价的商店 |
| `check_ownership` | `{"query":"Portal 2"}` | 按版本分别检查 Steam 游戏库和 ITAD 收藏，也可改用 `{"appIds":[620,400]}` |
| `price_history` | `{"appId":620,"days":180,"shopId":61}` | 查询最近半年 Steam 国区的月度价格区间和降价频率 |
| `library_stats` | `{"backlogMinutes":120,"limit":10}` | 返回 Steam 全库游玩统计、时长前五名和分页积压清单 |
| `budget_picks` | `{"budget":100,"currency":"CNY","maxGames":5,"gamesOnly":true}` | 在合并愿望单中选择未拥有的打折游戏，返回报价、合计和余额 |

两种名称查询都需要 ITAD API 密钥。搜索词会发给 ITAD 和 Steam 商店。默认使用国区，最多返回 20 项，完整名称优先。合并和查重只按 ID 判断。`steamSearchAvailable=false` 表示 Steam 商店搜索不可用。`storesAvailable=false` 表示无法取得商店报价，可用 `includeStores=false` 跳过报价查询。没有搜索结果、缺少映射或未同步的游戏库都不能证明没有购买。

## 折扣筛选与组合推荐

`wishlist_deals`、`waitlist_deals` 和 `budget_picks` 均支持以下筛选。可用 `{"gamesOnly":true,"genres":["RPG","Strategy"],"minScore":85,"yearFrom":2020,"yearTo":2025,"minCut":40}` 查找近几年评分较高、至少降价 40% 的 RPG 或策略游戏。

- `gamesOnly` 仅保留识别为本体的游戏。也可单独启用 `excludeDlc`、`excludeSoundtracks` 和 `excludeDemos`，或用 `types` 指定 `game`、`dlc`、`package`、`soundtrack`、`demo`。判断依据包括 ITAD 类型、标题和标签，原声带和试玩版可能误判。
- `minScore` 为 0 至 100 分。`scoreSource` 默认 Steam，也支持 `Metascore` 和 `Metacritic User Score`。年份包含两端，`genres` 与任一 ITAD 标签相同即可，忽略大小写。指定评分或年份后，缺少相应记录的游戏不会入选。
- 启用这些筛选后，每次最多检查 20 款候选。即使本页为空也请跟随 `nextOffset`，直到返回 null。合并列表中的 `priceMatches` 是通过价格条件的数量，`inspected` 是本页检查数量，`unavailable` 统计无法获取详情的数量。无法确定筛选后总数时 `matched` 返回 null。
- 预算必须指定单一币种，默认最多 5 款，可设为 1 至 20 款。每款只取最低合格价，优先选择最便宜的组合以买到尽量多款，同价沿用愿望单折扣排名。若返回 `nextRequest`，直接把它作为下一次参数，合并各页推荐。它已扣除用掉的预算和名额。请核实优惠码、平台和实时价格。工具不会下单。

## 历史与积压统计

`price_history` 输入 `appId` 或 `gameId`，默认 90 天，可查 1 至 730 天。省略 `shopId` 会汇总所选地区有记录的商店。按币种分别比较首末有记录月份的最低价。只统计同一商店相邻报价的下降，撤价或切换币种后重新计算。`priceDrops` 统计降价次数，`dropDays` 按 UTC 日期去重，`dropDaysPer30` 换算为每 30 天的降价天数。数据来自变价事件，空白月份没有观测值。

`library_stats` 默认将已记录时长不足 120 分钟的游戏计入积压，含 0 分钟。积压占比以时长已知的游戏为分母。`backlogMinutes` 设为 1 可只列出 0 分钟游戏。时长未知的游戏单独计数。游玩时长无法判断是否通关。

## 其他工具与分页

- game_details 输入 Steam 的 appId 或 ITAD 的 gameId，二选一。示例 `{"appId":620,"country":"CN"}`。返回已有的评分、发行信息、各币种最佳报价和历史低价。
- wishlist_deals 示例 `{"country":"CN","currency":"CNY","maxPrice":80,"minCut":30,"limit":5}`。合并 Steam 和 ITAD 愿望单，按 ITAD ID 去重，默认排除 Steam 游戏库和 ITAD 收藏里的已知游戏。先按价格条件筛选，再按历史低价信号、折扣幅度排序，最后在当前页应用详情筛选。每个币种保留一条最低合格报价，限制预算时须指定币种。
- lowOnly 只保留达到或低于已记录史低的报价。near_low 表示比史低高出不超过 10%。缺少同币种史低时标为 unknown。价格信号不评价游戏质量。unmapped、unresolvedLibrary 和 missingPrices 分别提示愿望单映射、已购映射和报价缺失。未启用详情筛选的 wishlist_deals 每页最多补查 6 个缺失标题。最多处理一万个 Steam ID 和两千个待查价游戏，翻页时会重新检查两边的愿望单和已购记录。
- wishlist_deals 最多复用 6 小时内已确认的 Steam ID 映射。第一页实时查价，后续页在筛选条件和待查价游戏一致时最多复用 60 秒的排序结果。若报价更早到期，缓存随之失效。重新从 offset 0 查询可以刷新价格，数据改变后分页顺序也可能变化。
- 本地 stdio 缓存只驻留在进程内存中。托管 Worker 使用原 D1 表中的两条加密记录，保存配置后旧缓存失效。旧版静态令牌 Worker 只使用批量查询。
- 价格工具会忽略已过期、到期时间无效、价格或折扣异常的报价。missing 和 missingPrices 表示应用筛选条件前没有有效报价的游戏。原价或超出预算的有效报价不计入缺失。

- waitlist_deals 按 ITAD 游戏 ID 排除已在 Collection 中的游戏。默认国区，折扣至少 1%，每页 20 款。includeOwned 设为 true 时包含已收藏项。用 nextOffset 继续读，直到返回 null。即使当前页没有打折游戏，也可能有下一页。
- steam_prices 输入 1 至 25 个 Steam App ID，先映射到 ITAD，再查询报价。未匹配的记录返回 null。保留原币种、价格及推广链接。
- collection 分页读取个人收藏。未同步至 ITAD 的 Steam 游戏不会被自动排除。可传 categoryId 筛选，0 是有效分类。
- collection_categories 按 ITAD 中的顺序列出分类。
- collection_copies 按游戏 UUID（gameId）、商店编号（shopId）和激活状态（redeemed）筛选后分页。游戏可能有多份副本，也可能没有副本记录。工具不返回私人备注或标签。

## 分发与数据使用

每位用户自行部署并注册自己的 ITAD 应用。项目不提供公共代理、共享密钥或独立的公共价格数据库。保留 ITAD 来源、原价及推广参数。若改成集中托管或改变使用方式，请重新核对 [API 条款](https://docs.isthereanydeal.com/)。

## Steam 游戏库与查重

在 .env 或 Worker 的加密配置中设置 STEAM_ID64（17 位个人账号数字 ID）。读取游戏库还需 STEAM_API_KEY。请勿记录 Steam 请求 URL，其中含有密钥。参见 [Steam API 条款](https://steamcommunity.com/dev/apiterms)。

- steam_library 按累计分钟数排序。unplayedOnly 为 true 时只列出记录为 0 分钟的游戏。缺失时长单独统计。总时长涵盖全部可见游戏。未额外请求玩过的免费游戏。
- steam_wishlist 按优先级返回公开愿望单的 App ID。若接口未返回列表，无法区分隐私限制与空列表。
- check_ownership 每次最多检查 25 个 Steam App ID。需要 Steam 游戏库权限、ITAD API Key 和收藏授权。steam_library 表示 Steam 库命中，itad_collection 表示仅 ITAD 命中，not_listed 表示两边均未列出，unmapped 表示缺少一方的 ID 映射。ITAD 收藏可能由用户手动添加，不能据此判断具体版本或激活状态。
- steam_prices 可传入 {"appIds":[620],"countries":["CN","US","JP"]}。最多 4 个市场，保留原币种，不折算。country 与 countries 二选一。

建议依次调用 steam_wishlist、check_ownership 和 steam_prices。waitlist_deals 仍只排除 ITAD 收藏，不自动合并 Steam 库。

## 本地运行

需要 Node.js 22.13 或更新版本。进入解压后的项目目录，在私有目录操作，不要把凭据放在手机公共下载目录。

1. 运行 `npm test`，无须安装 npm 依赖或提供凭据。浏览器测试需要 Google Chrome，Linux 下使用 `google-chrome` 命令。
2. 复制 local.example.env 为 .env。在 [ITAD 后台](https://isthereanydeal.com/apps/) 创建个人应用，填写自己的 ITAD_API_KEY。仅按 Steam ID 查价只需此项。
3. 读取个人数据还需在 .env 填入 ITAD_CLIENT_ID 和 ITAD_CLIENT_SECRET。回调地址为 http://127.0.0.1:18736/callback 。执行 npm run login，在同一设备浏览器打开输出的链接并授权。令牌保存在 .local-token。若 ITAD 不接受本机回调，可在 .env 手动配置已有的 ITAD_ACCESS_TOKEN，该变量优先于令牌文件。
4. 执行 npm start --silent 启动标准输入输出模式。客户端工作目录设为项目根目录，命令为 node，参数依次为 --env-file-if-exists=.env 和 src/stdio.mjs。
5. 从旧版升级后请重新运行 npm run login。若 ITAD 返回刷新令牌，本地 stdio 会在请求时检查有效期，剩余不足 30 秒时刷新。遇到 401 最多重试一次，403 请检查权限。若返回 invalid_grant，请重新授权。ITAD_ACCESS_TOKEN 为静态覆盖值，使用登录助手前请移除它。

.local-token 是含有长期凭据的明文文件，请勿分享。Unix 下新文件权限为 0600。多个本地进程通过 .local-token.lock 串行刷新。若异常退出后锁目录残留，先停止所有使用该目录的客户端，再删除空锁目录。

运行 npm run smoke 可实测《传送门 2》价格接口。npm run smoke -- --personal 还会请求个人收藏和愿望单，读取完整列表但只打印检查状态。npm run smoke -- --steam --personal 可同时实测 Steam 和查重。添加 `--research` 可验证名称搜索及历史接口。运行 `npm run smoke -- --research --steam --personal` 还能检查按名称查重、积压统计和预算组合。CI 不访问个人数据。

## Cloudflare Access 托管 OAuth

在 `/setup` 右上角选择「中文」或「English」，或者打开 `/setup?lang=zh` 和 `/setup?lang=en`。默认中文。浏览器在本站记住偏好一年，连接检查、表单错误和 ITAD 授权回调沿用该语言。升级 1.2.0 沿用原 D1、VAULT_KEY 和授权范围。

参见 [部署说明](ACCESS.md)。提前配置好 Access、专用 Worker、D1 和 VAULT_KEY 后，运行 `npm run deploy` 即可检查打包、初始化表结构、部署并验证匿名访问限制。新版在 /setup 提供单用户配置和 ITAD 授权，通过 D1 加密保存配置并自动刷新。ChatGPT 连接地址为服务域名下的 /mcp。不要将 Access 的登录范围扩大到其他人，所有允许访问的人会共用同一个游戏账户。

## 旧版静态令牌 Worker

英文 README 包含独立部署步骤。请使用新 Worker，避免覆盖现有服务。/mcp 仅支持带 Bearer 请求头的单用户客户端，不接受浏览器 Origin 请求。MCP_TOKEN 与 ITAD 访问令牌用途不同，前者供客户端访问 Worker，后者供 Worker 读取 ITAD。请勿发给他人。

仅旧版静态令牌 Worker 需要手动更新 ITAD_ACCESS_TOKEN，不能将整个 .local-token 文件填入密钥。在 ChatGPT 中使用请选上面的托管 OAuth 方案。禁止把 .env、.local-token、用户数据或真实令牌提交到仓库。

遵守 [ITAD 条款](https://docs.isthereanydeal.com/)。若准备公开运营服务或提供可能与 ITAD 竞争的功能，先向 ITAD 核实。原项目来源及声明见 THIRD_PARTY_NOTICES.md。
