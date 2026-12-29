# GameShelf MCP

[English](README.md) · [下载最新版](https://github.com/xaver985/game-shelf/releases/latest) · [更新记录](CHANGELOG.md) · [测试结果](https://github.com/xaver985/game-shelf/actions/workflows/test.yml)

GameShelf 是一个自托管的 MCP 服务器。它能在一次对话里帮你查 Steam 游戏库、对照 [IsThereAnyDeal](https://isthereanydeal.com/)（ITAD）收藏，再从两份愿望单里找出值得关注的折扣。

每个实例只供一人使用。1.5.3 默认提供 15 个只读工具，托管 Worker 显式开启历史后共 18 个。工具不会修改你的收藏或愿望单，也不会下单。

## 可以这样问

- 我买过《星露谷物语》吗？如果有几个同名版本，把每个版本在 Steam 和 ITAD 的记录分开列出来。
- 未来 24 小时内有哪些限免游戏快结束了？把领取链接和条件也列出来。
- 最近两周，我在 Steam 上玩得最多的是哪几款游戏？
- 《传送门 2》现在的国区报价比近三个月的最低价高多少？
- 我有 100 元预算。帮我从两个愿望单里挑几款打折的 RPG，只看本体，Steam 好评率至少 85%。
- 我的 Steam 库里有多少游戏玩了不到两小时？其中有多少是零分钟？

## 选择运行方式

如果你用 ChatGPT，可以把 GameShelf 部署到 Cloudflare。如果桌面客户端能通过标准输入输出（stdio）启动本地服务，直接用 Node.js 运行即可，无需准备域名。

### 部署到 Cloudflare

首次部署请先按[手机图文指南](DEPLOY.zh-CN.md)配置 Cloudflare Access，保护整个专用域名，只允许自己的账号访问。所有获准访问的人都能查询同一份游戏库。

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

按钮会创建 Worker 并初始化 D1。绑定自定义域名后，先用无痕窗口访问 `/setup`，确认未登录时看不到表单。登录后按页面提示填写密钥、连接 ITAD 并检查连接。右上角可以切换中英文，浏览器会记住选择。

MCP 客户端和 ITAD 应用各有一个回调地址。下表以 `games.example.org` 为例，请换成自己的域名。

| 地址 | 填在哪里 |
| --- | --- |
| MCP 客户端显示的回调地址 | Cloudflare Access 的 Managed OAuth 设置 |
| 配置页显示的 `https://games.example.org/itad/callback` | ITAD 应用的回调地址 |
| `https://games.example.org/mcp` | ChatGPT 或其他 MCP 客户端的服务器地址 |

已有实例请先阅读[升级预检与回滚](docs/history-release.zh-CN.md)和[部署说明](ACCESS.md)。保留原 D1、`VAULT_KEY` 和 ITAD 权限，单独备份密钥。更换密钥会导致原数据无法解密。

### 在电脑上运行

安装 Node.js 22.13 或更高版本。把源码解压到只有自己能访问的目录，进入项目根目录，将 `local.example.env` 复制为 `.env`。如果只想查价，填好 ITAD API 密钥后就可以运行 `npm run smoke`，用《传送门 2》测试连接。

| 想查询的内容 | 需要的配置 |
| --- | --- |
| 游戏名称、限免活动、订阅服务、评分和价格 | [注册个人 ITAD 应用](https://isthereanydeal.com/apps/)，填写 `ITAD_API_KEY` |
| Steam 公开愿望单 | 填写 17 位数字账号 ID `STEAM_ID64`，并将愿望单设为公开 |
| Steam 游戏库和游玩统计 | 填写 `STEAM_ID64` 和 [`STEAM_API_KEY`](https://steamcommunity.com/dev/apikey) |
| ITAD 收藏、分类和愿望单 | 填写 `ITAD_CLIENT_ID` 和 `ITAD_CLIENT_SECRET`，完成下方授权 |

查重需要 ITAD API 密钥，还要能读取 Steam 游戏库和 ITAD 收藏。合并愿望单和预算推荐还会读取两边的愿望单及报价，需要配齐表中各项。

要读取 ITAD 个人数据，请将应用回调地址设为 `http://127.0.0.1:18736/callback`，运行 `npm run login`，在同一台电脑上打开终端给出的链接。授权范围为 `wait_read` 和 `coll_read`。

在 MCP 客户端中，将工作目录设为项目根目录，启动命令填 `node`，参数依次填 `--env-file-if-exists=.env` 和 `src/stdio.mjs`。也可以在终端运行 `npm start --silent`。程序启动后会等待客户端从标准输入发送请求。

## 工具说明

在聊天客户端里可以直接提问。如果你想自己调用工具，表中的 JSON 就是请求参数。默认查中国区（`CN`），价格保留商店的原币种。

### 查游戏、查重和比价

| 工具 | 参数示例 | 用途 |
| --- | --- | --- |
| `search_games` | `{"query":"星露谷物语","limit":5}` | 搜索 Steam 和 ITAD，获取游戏 ID 及当前有报价的商店 |
| `check_ownership` | `{"query":"Portal 2"}` | 逐一核对候选版本在 Steam 库和 ITAD 收藏里的记录 |
| `game_details` | `{"appId":620,"country":"CN"}` | 查看评分、订阅服务、现价和各商店的历史最低价 |
| `steam_prices` | `{"appIds":[620,400],"countries":["CN","US"]}` | 用 Steam App ID 比较不同地区的报价 |
| `giveaways` | `{"expiresWithinHours":24,"limit":10}` | 查看一天内到期的限免活动、领取链接和截止时间 |
| `price_history` | `{"appId":620,"days":180,"shopId":61}` | 查询近半年 Steam 的月度价格区间和降价次数 |

`giveaways` 汇总 ITAD 正在进行的限免活动，不支持按地区筛选。领取前请到商店确认所在地区能否参加、是否可以永久保留。省略 `expiresWithinHours` 时也会列出截止时间未知的活动。即使本页筛完为空，只要有 `nextOffset` 就可以继续翻页。`invalidCount` 表示因数据异常而跳过的活动数。

`game_details` 的 `subscriptions` 列出该地区收录这款游戏的订阅服务，以及已知的下架时间。它不会查询你的订阅资格。`storeLows` 列出各商店的历史最低价和日期。批量查价时，给 `steam_prices` 加上 `"includeStoreLows":true` 即可。空列表表示未查到匹配记录，`null` 表示没有取得可靠数据。若只有部分记录可用，结果会带上 `subscriptionsIncomplete` 或 `storeLowsIncomplete`。

如果只想比较现价和历史低价，用 `game_details` 就够了。有数据时，`historyLow.m3`、`historyLow.y1` 和 `historyLow.all` 分别给出近三个月、近一年和有记录以来的最低价。想知道哪天降了价、降过几次，可以用 `price_history`。

名称搜索优先显示完整匹配的标题，默认返回 5 项，最多 20 项。不同版本可能同名，查重时按 ID 核对。知道 Steam App ID 的话，给 `check_ownership` 传入 `{"appIds":[620,400]}` 即可。它和 `steam_prices` 每次最多接受 25 个 App ID。

`not_listed` 表示两边都没查到，`unmapped` 表示缺少一方的 ID 对应关系。ITAD 收藏可能是手动添加的，记录本身不能证明游戏已激活。如果 `unredeemedCopies` 大于零，购买前可以先核对这些副本。这里只统计 ITAD 明确标记为未激活的副本。只查到这类副本时，状态为 `unredeemed_copy`。缺少对应 ID 或查询失败时返回 `null`。`mappingInvalid` 表示对应的 ID 格式异常。若 `copiesIncomplete` 为真，查到的正数只代表已确认的最低数量，无法确认时仍返回 `null`。

`game_details` 和 `price_history` 接受 Steam 的 `appId` 或 ITAD 的 `gameId`（UUID），二选一。`steam_prices` 可用 `country` 查一个地区，或用 `countries` 查最多四个地区。

**怎样理解降价频率？** 假设两家商店在同一天各降价一次，结果会记为两次降价（`priceDrops`），一个降价日（`dropDays`）。工具只比较同一商店、同一币种的相邻报价，商店撤下报价后，下次上架的价格会作为新的比较起点。降价日按 UTC 日期去重，`dropDaysPer30` 表示平均每 30 天有几天降价。

`price_history` 默认查 90 天，接受 1 到 730 天的查询范围。省略 `shopId` 可汇总该地区有记录的商店。每种货币分别比较首末两个有记录月份的最低价。ITAD 记录的是价格变动，某月没有记录时，无法据此推断整月价格。

### 筛选折扣和安排预算

| 工具 | 参数示例 | 用途 |
| --- | --- | --- |
| `wishlist_deals` | `{"currency":"CNY","maxPrice":80,"minCut":30}` | 合并两份愿望单，找出单价不超过 80 元、至少降价 30% 的游戏 |
| `waitlist_deals` | `{"country":"CN","minCut":50,"limit":20}` | 只查 ITAD 愿望单，筛选半价或更低的报价 |
| `budget_picks` | `{"budget":100,"currency":"CNY","maxGames":5}` | 总价不超过 100 元，最多选 5 款 |

合并查询按 ITAD ID 去重，默认排除 Steam 库和 ITAD 收藏中已知的游戏。只查 ITAD 时，工具仅依据 ITAD 收藏排除已购项。两个折扣工具都可用 `includeOwned: true` 保留已购项。

例如，想找 Fanatical 出售、能在 Steam 激活、两天内到期的报价，可传入 `{"shops":["Fanatical"],"drm":["Steam"],"expiresWithinHours":48}`。这组条件也适用于 `game_details` 和 `steam_prices`。查 Steam 自营报价请用 `{"shops":["Steam"]}`。`drm` 只匹配明确标注的激活平台，Steam 自营报价也可能没有这项信息。同一列表内匹配任一完整名称即可，忽略大小写。不同条件需同时满足，筛完再比价。指定时限后会排除截止时间未知的报价。单独列出的各店历史低价只受 `shops` 限制。

`maxPrice` 限制每款游戏的价格，`budget` 限制整组游戏的总价，两者都要指定币种。预算推荐从最便宜的合格报价开始选，让预算尽量覆盖更多游戏。同价时优先考虑历史低价和折扣幅度。默认最多选 5 款，可设为 1 到 20 款。

`strategy` 默认值为 `count`。想先看折扣幅度最大的游戏可选 `discount`，优先考虑达到或接近地区史低的游戏可选 `low`，优先看快到期的报价可选 `expiry`。这三种策略按每款游戏最便宜的合格报价排序，跳过剩余预算买不起的游戏，最终能买到的款数可能少一些。

同一款游戏有多条报价时，如果价格和折扣相同，会优先选截止时间已知且更早到期的那一条。购买前请核对激活平台、优惠码和到期时间。

继续推荐时，把 `nextRequest` 原样传给下一次调用。它包含剩余预算、可选名额和用于核对报价清单的 `snapshotId`。如果候选报价发生变化、查询期间有报价到期，或旧客户端续页时没有传回这个 ID，结果会提示 `restartRequired: true`。这次调用不会扣减预算。请丢弃之前的推荐，按最初的预算和筛选条件从第一页重新计算。

三个工具都支持按类型、评分和发行年份筛选。比如要从愿望单里找 2020 年以来发行、Steam 好评率至少 85% 的角色扮演或策略游戏，可以把下面的参数传给 `wishlist_deals`。

```json
{
  "gamesOnly": true,
  "genres": ["RPG", "Strategy"],
  "minScore": 85,
  "yearFrom": 2020
}
```

- `gamesOnly` 只保留识别为本体的游戏。也可分别开启 `excludeDlc`、`excludeSoundtracks`、`excludeDemos`。原声带和试玩版的判断会参考标题和标签，偶尔会误判。
- `genres` 匹配任一完整的 ITAD 标签，忽略大小写。`types` 则按商品类型筛选，可选 `game`、`dlc`、`package`、`soundtrack`、`demo`。
- `minScore` 取值为 0 到 100。`scoreSource` 默认使用 `Steam`，也可选 `Metascore` 或 `Metacritic User Score`。`yearFrom` 和 `yearTo` 包含起止年份。缺少相应评分或年份的游戏无法通过该项筛选。

### 看游戏库和游玩记录

| 工具 | 参数示例 | 用途 |
| --- | --- | --- |
| `library_stats` | `{"backlogMinutes":120,"limit":10}` | 统计总时长、中位数和游玩时间最长的五款游戏，列出积压清单 |
| `steam_library` | `{"unplayedOnly":true,"limit":20}` | 列出 Steam 记录为零分钟的游戏 |
| `steam_wishlist` | `{"limit":20,"offset":0}` | 按优先级读取公开愿望单中的 App ID |
| `collection_categories` | `{}` | 查看 ITAD 收藏分类和编号 |
| `collection` | `{"categoryId":0}` | 按分类浏览 ITAD 收藏，省略分类可查全部 |
| `collection_copies` | `{"shopId":61,"redeemed":true}` | 查询标记为已激活的 Steam 副本，也可按 `gameId` 筛选 |

两个游戏库工具都会统计近两周的总分钟数（`recentMinutes`）、玩过的游戏数（`recentGames`）和时长前五名（`mostPlayed2weeks`）。给 `steam_library` 传入 `{"recentOnly":true}`，可按最近两周的游玩分钟数（`minutes2weeks`）从多到少翻页。如果 Steam 两个接口的记录有出入，会保留游戏库已报告的分钟数，并标记 `recentConflict`。近期记录缺失或有冲突时，近两周的汇总和前五名返回 `null`，只查近期游戏则提示数据不可用。

积压清单默认收录已知游玩时长不足两小时的游戏，包含零分钟。时长未知的游戏单独统计，不计入积压比例的分母。将 `backlogMinutes` 设为 1 就能只看零分钟记录。游玩时长无法说明是否通关。Steam 查询不会额外纳入仅因玩过而出现的免费游戏。

同一款游戏在 ITAD 里可能有多份副本，也可能没有副本记录。副本查询不会返回私人备注或标签。

### 在托管 Worker 查询每日历史

可以问：“相对上一个正式采集日，哪些商品确实降价了？请把持有变化、限时提醒和证据不足分开列出。”新客户端可直接读取已保存的日期，无需此前的对话。默认托管 Worker、旧版 Worker 和 stdio 保留 15 个工具。托管站点用服务端配置 `HISTORY_MODE=read` 在 Access 验证后增加三个只读工具。`HISTORY_MODE=daily` 还允许处理指定的 Cron 事件。单独设置模式不会改变触发器。实际能力以当前连接的 `tools/list` 为准。所有工具只读，不能启动采集、换号或调度。

| 要查什么 | 工具 | 参数示例 |
|---|---|---|
| 今天是否可用，实际采样时刻、来源覆盖、正式结果、末轮和等待状态 | `snapshot_status` | `{}` |
| 当天各店报价、商品条件和无报价游戏 | `daily_snapshot` | `{"scope":"paid","view":"official","limit":20}` |
| 相对最近一个更早正式日的差异和临期提醒 | `daily_changes` | `{"view":"official","limit":20}` |

1. 先查 `snapshot_status`。省略 `date` 默认取北京时间今天。回看时传入 `YYYY-MM-DD`，限今天和之前 29 个北京自然日。三个工具只覆盖 ITAD 国区付费商品，金额均为 CNY 整数分。Steam 商店直查、GOG 直查和 Epic 不在覆盖范围内。`scope: "giveaway"` 返回 `disabled`。原 `price_history` 的市场和 UTC 日期口径不变。
2. 分开看正式结果 `official`、末轮 `latestAttempt` 与任务 `schedule`。首个通过完整校验并成功发布的结果锁定日价。完整空列表为 `empty`，已有商品但来源明确无报价为 `no_offers`。缺失、部分和失败分别为 `missing`、`partial`、`failed`。采集中可能为 `running`，限流后可能仍在 `waiting`，查看 `retryAt`。迟到、失败或补采不会改写正式日价。默认视图不拿昨天的价格填今天。两个分页工具传 `latest` 可查看末轮。
3. 对两个日期分别调用 `daily_snapshot`，把各自的 `snapshotId` 与 `daily_changes` 的 `snapshotId`、`baselineSnapshotId` 配对。只有 `adjacent` 可以按相邻自然日解释。`gap` 仅比较间隔观测，`no_baseline` 不能证明新出现优惠。过期日期不可读。即使一页较短也要继续，把 `nextCursor` 原样传入 `cursor`，其余参数和工具不变，直到游标为 null。每页 1 至 20 项。结果变更、跨北京午夜或经过 15 分钟后，丢弃旧页并从头读取。
4. 漏价、跨午夜采集或匹配不明都不能证明免费或优惠结束。结合 `sourceCoverage`、`historyCoverage`、报价可比性和消息解释。旧包未登记时历史覆盖保持未知，核验后才可补登记。即使价格证据完整，旧版非空 Steam 库缺少应用轨迹时，库变化归因仍可能未知。同期有独立依据的收藏或订阅变化仍可列出。单纯目录改指不能认定为持有变化。
5. 标价差 `price.deltaMinor` 与含税费差 `price.totalDeltaMinor` 分开看，负数表示降低。核对店铺、版次、平台、激活、券码、许可和续费条件。临期提醒也可能来自未变价的商品。`not_found` 只能表示未发现。本体、订阅或未兑换副本都不能证明拥有所有版次和 DLC。缺少独立校验时，购买资格保持未知或受阻。历史页不能确认当前可购，购买前仍需核实。

当天采集不完整时，在 `snapshot_status` 的 `latestAttempt.prices` 查看 `activeQuoteGames`、`inactiveOnlyGames`、`noOfferGames`、`unknownGames`，分别统计采样时有有效报价、仅有非活动报价、明确空报价和覆盖未知的游戏数。来源明确返回 `deals: []` 才能记为该次没有报价。缺行仍是未知，未发售或订阅制也不例外。至少两轮已登记、末轮已登记且有可用价格表，查询无冲突时，`missingInEveryRegisteredAttempt` 统计每个已登记轮次都缺行的游戏数。用 `daily_snapshot` 的 `view: "latest"` 分页查看 `issues` 中的 `missing_in_every_registered_attempt`。不可借用其他地区、实时价格或其他轮次填补缺口。

按商品观察标价时，可用 `{"view":"listings","limit":20}` 调用 `daily_snapshot`，读取 **`listingObservation.items`** 并按外层 `nextCursor` 翻页。两日分别优先采用正式记录，无正式记录时仅可用缺口能定位到具体缺行的已验证末轮。只有 `reason=observed` 才给出相对上一个北京自然日的标价差额 `listedDeltaMinor`。ITAD 链接 UUID 是未承诺长期稳定的线索。不要将此结果用于严格降价、结算、购买建议或临期提醒。参阅[选择与配对规则](docs/history-release.zh-CN.md)。

[Worker 模式、升级预检与回滚](docs/history-release.zh-CN.md) · [离线夹具配置](history.example.json)。历史功能和 Cron 默认关闭。获准后按[部署清单](history.example.env)管理 08:45 定时采集，启用有界等待，并回收当前修订中超过 30 个北京自然日窗口的已确认记录。停采时仍须完整保留其他任务。可运行 `node --test test/worker-history.test.mjs` 离线预演。获准上线后，先核对 D1 结构、单用户 Access 和已保存的 Steam、ITAD 设置。首次符合条件的事件可以建立新的账户修订。可选北京时间 08:45 采集，不能保证 09:00 前发布。切换模式后请重新连接客户端。

## 常见问题

**可以用中文名查游戏吗？** 可以。比如输入“星露谷物语”或“《星露谷物語》”都能查找 Stardew Valley。名称搜索和查重会处理书名号与全角数字。对于[译名表](src/title-aliases.mjs)收录的名称，必要时还会向 Steam 和 ITAD 补查一次英文名。`aliasMatch` 表示英文名完全匹配。若补查失败，已有结果会标记 `aliasUnavailable`。未收录的译名仍可尝试原名或 Steam App ID。例如，用 `check_ownership` 查询 `{"appIds":[413150]}` 就能直接核对《星露谷物语》的记录。搜索为空不能证明没有买过。

**为什么看不到 `giveaways`？** 1.5.3 的 15 个基础工具包含限免查询。先确认客户端连到升级后的服务，再刷新工具列表。刷新后可能要等一会儿。

**为什么这一页为空，却还有下一页？** `waitlist_deals` 先取一页再筛选。`wishlist_deals` 先把符合价格条件的游戏排序，再逐页检查评分等详情。每次最多检查 20 款的详情。只要 `nextOffset` 不是 `null`，就可以把它作为下一次的 `offset`，其余筛选条件保持不变。翻阅 `wishlist_deals` 时建议同时传回 `snapshotId`。如果收到 `restartRequired`，请去掉 `offset` 和 `snapshotId` 重新查询。旧客户端仍可只传 `offset`，但这样无法检查翻页期间清单是否发生变化。

<details>
<summary>报价、缺失数据和缓存</summary>

- `lowOnly` 保留达到或低于地区历史最低价的报价。`near_low` 表示高出史低不超过 10%。缺少同币种史低时记为 `unknown`。每款游戏在合并结果中按币种各保留一条最便宜的合格报价。
- `missing` 和 `missingPrices` 统计筛选前就没有有效报价的游戏。过期或格式异常的报价会被忽略。`unmapped` 和 `unresolvedLibrary` 分别提示愿望单和游戏库中未匹配的 Steam ID 数量。
- `priceMatches` 表示符合价格条件的游戏数。预算推荐只统计币种及金额精度符合要求、当前余额能单独买下的游戏。`inspected` 是本页已检查的数量，`unavailable` 是详情缺失或无效的数量。暂时无法确定筛选后的总数时，`matched` 为 `null`。
- 合并查询最多处理 10,000 个不同的 Steam ID 和 2,000 款待查价游戏。未启用详情筛选时，`wishlist_deals` 每页最多补查 6 个缺失标题。
- 每次翻页都会重读个人列表。已确认的 ID 对应关系可复用 6 小时。`offset` 为 0 时重新查价，后续页在价格条件和候选游戏不变时最多复用 60 秒，报价提前过期则缓存随之失效。列表或报价变化可能影响排序。
- 游戏公开资料最多缓存 128 款，有效期一小时。指定 `expiresWithinHours` 时每次都会重新查价。订阅服务、各店史低和副本状态均按需查询。
- 本地缓存保存在进程内存里。托管 Worker 在 D1 中加密保存三条缓存记录，重新保存配置后失效。旧版静态令牌 Worker 不保留跨请求缓存。

</details>

<details>
<summary>查询慢时，怎样查看耗时和缓存情况？</summary>

从 1.4.0 开始，跨区比价最多同时查询两个地区。请求各店史低时，每个地区的现价和史低也会同时查询。愿望单批量查询和游戏详情筛选各自最多并发两项，完成一项就补上下一项。返回顺序不受请求快慢影响。

配置好 ITAD API 密钥后，运行 `npm run smoke -- --metrics` 即可查看一次查价的统计。下方其他检查命令也能加上 `--metrics`。如果 MCP 客户端能显示响应元数据，无论工具调用成功还是失败，都可以在 `result._meta["gameshelf/performance"]` 中看到这些数字。

- `elapsedMs` 是工具处理耗时，包含等待上游响应的时间。`requests` 统计向 Steam 和 ITAD 发出的数据请求，重试也算在内。`failedRequests` 记录网络失败和非 2xx 响应次数，`retries` 记录遇到 401 后的重试次数。重试成功时，结果正常也可能看到一次失败记录。授权令牌交换和存储操作不计入请求数。
- `mappingHits` 和 `mappingMisses` 按 Steam ID 统计缓存命中与未命中次数。`infoHits` 和 `infoMisses` 按游戏详情统计。`priceHits` 和 `priceMisses` 按整份报价排序结果统计。查询首页或指定临期时限时会直接查价，这两项都记为零。
- `cacheReadErrors`、`cacheWriteErrors` 分别记录缓存读写失败次数，`cacheOversize` 记录因数据过大而跳过的写入次数。

每次调用单独统计。统计中不含游戏名、账号或游戏 ID、搜索词、网址及密钥。GameShelf 不保存统计历史，也不向第三方发送这些数字。

必需数据查询失败后，GameShelf 会停止为本次调用派发新任务，等已发出的请求结束，再返回最先出现的错误和最终统计。上游数据接口出错时，`result._meta["gameshelf/route"]` 只保留接口路径，不含查询参数。已开始的令牌交换会完成必要的写回和解锁。商店史低等可选数据暂时不可用时，仍可查看当前价格。

ITAD 限流时，错误文本会包含 `ITAD HTTP 429`。如果 ITAD 提供了有效的 `Retry-After`，即使客户端看不到元数据，也能从第二段文本读到建议等待的秒数。相同的数值也会写入 `result._meta["gameshelf/retryAfterSeconds"]`。GameShelf 接受整数秒或 HTTP 日期，剩余时间向上取整，最多提示 86,400 秒。缺失、无效或已过期的值会被忽略。收到 429 后，GameShelf 不会休眠或自动重试。已有退避机制的客户端可以取两个等待时间中较长的一个，只等一次。

</details>

<details>
<summary>检查连接与本地授权</summary>

- `npm test` 使用模拟数据，运行测试不需要账号或安装 npm 依赖。浏览器测试需要 Google Chrome，Linux 上的命令名为 `google-chrome`。
- 在本地依次安装迁移到 `0005_staging_guards.sql` 后，`stageEvidence` 会先登记加密引用，再暂存分块。新会话用 `listEvidence` 并设置 `limit: 1` 可以查看最新登记的一轮，其中可能包含失败或未完成的记录。分页按登记序号倒序，每页 1 至 20 条。续查时沿用相同的范围、北京日和页大小，传入 `nextCursor`。新登记的轮次要刷新首屏才能看到。已登记轮次的暂存状态会随写入进度变化。
- 升级时先暂停本地写入。0005 会保护已登记、待确认的包，防止其他客户端替换清单或改动身份字段。即使沿用旧版入口，保留尝试行、写入分块和确认就绪时也都要符合数据库中的活动修订。安装中断时，先完成迁移再恢复使用。原有数据会保留，读取时仍需校验。
- `readEvidence` 会重新核验单轮整包并判断候选资格。写全分块后、确认前中断的包可只读核验，结果标为 `ready: false`。要完成暂存，需显式调用 `recoverEvidence` 或用原包重试。缺块时必须提供原始密文。这些操作都不会改写正式快照。换号后旧引用和游标失效。未登记的旧包仍需原始采集 ID 和封装指纹。列表为空时，历史覆盖情况仍然未知。
- 本地历史访问统一使用 `snapshotHistory(db, {scope, key, account, clock})`。它的 `official`、`list`、`read`、`recover`、`stage` 和 `publish` 会核对实时账户，只接受含今天在内的最近 30 个北京自然日。时钟由宿主提供，默认用 `Date.now`。过期日期即使没有登记也返回 `expired`。从底层接口切换时，分页要从第一页重新开始，保留期内的原单轮引用仍可用。底层接口未实施保留期，只供内部使用，切换前须停止旧写入方。
- 本地只读比较使用 `src/snapshot-history-compare.mjs` 中的 `compareSnapshotHistory(db, authority, {date})`，沿用上述可信范围、密钥、账户回调和时钟。传入今天的北京日期，默认比较今天和昨天的正式记录。指定更早的 `baselineDate` 可查看间隔观测。登记顺序和迟到的早期采样都不能改变正式记录。
- 使用 `view: "latest"` 检查最新一轮，选填的 `reference` 必须仍指向该轮。同日采样和完成时间均严格更早的可信记录可排除无依据的结论，例如最新报价丢失了续费金额。这些记录不能提供跨日基价或增加连续天数。此处不判定最终购买资格。
- 每次比较都从首屏开始，`limit` 为每页 1 至 20 条。缺少正式记录、索引不完整、冲突、过期、换号或读取未确认时只返回状态。今日登记超过 64 轮或两日核验的快照编码合计超过 24 MiB 时返回 `partial`。即使成功也保留 `coverage: "unknown"`，旧库仍可能存在未登记的包。
- 离线分层入口为 `src/snapshot-assessment.mjs` 的 `assessSnapshots(current, history, {scope, reportAt, view, historyCoverage, checks})`。传入采集器原对象、独立指定的账户范围和毫秒时刻。默认查看本次尝试，`view: "official"` 查看当日首份完整记录。仅在可信的封闭合成样本中明确设置 `historyCoverage: "confirmed"`，默认值为 `"unknown"`。缺失、过期或矛盾的基线仍会阻止比较。
- `report.sourceCoverage` 表示本次请求覆盖，`games[].coverage` 区分来源无报价、缺行和部分结果。逐报价的 `price.deltaMinor` 仅比较同店同版同条件、已确认覆盖的 CNY 标价，`totalDeltaMinor` 还要求两侧已知含税与额外费用。间隔观测单列。报价和到期提醒均不能证明可买。
- `ownership.game` 记录游戏级证据，`not_found` 表示未查到。收藏、订阅、未兑换或存在已兑换副本均不能证明当前账户拥有整套商品。确切版次关系见 `ownership.relation`。只有 `eligibility.status === "eligible"` 才表示合成验证条件齐备。未明确的状态都保留 `purchaseBlocked: true`。
- `checks` 只供可信的本地模拟，示例见 `test/snapshot-assessment.test.mjs`。每条绑定 scope、observedAt、finishedAt、gameId、完整 offer 与失效毫秒 validUntil。一次完整确认需同时有当前商品明确未持有、明确的税费及地区、平台、激活、许可、续期、优惠和前置条件全部通过。不能拼接残缺记录。未接入真实订单或店铺账户。
- 同一个历史读取模块的 `assessSnapshotHistory(db, authority, {date, view})` 沿用正式引用和分页核验。数据库无法证明旧包都已登记，历史覆盖仍未知，分层结果不输出确定价差或可购结论。保留具备完整商品依据且未被否决的店铺期限。原 `compareSnapshotHistory` 仍供日价观测，其旧筛选标记不能授权购买。
- 使用 `previewSnapshotRetention(db, authority, {limit, cursor})` 可只读盘点整个本地数据库。每页最多 100 项，分别统计正式引用和证据登记，同一数据包只计一次。扫描中断或返回 `restart_required` 时，丢弃已累计的分页结果，从头重查。预览涉及不同账户的存储元数据，不能验证密文或授权删除，不会移除任何记录。
- 历史库按账户修订、来源、市场、币种、分组、范围版本和北京自然日保留唯一正式引用。首个通过校验并成功提交的包成为当天的正式记录。新会话可以按日读取并核验整包，引用损坏时会报错。托管站点在加密设置中保存不透明修订。Worker 只有在启用后收到合规的定时事件才会采集和发布。MCP 查询不会启动采集。
- 本地宿主使用 `src/snapshot-application.mjs` 的 `snapshotApplication(db, {key, clock})`。仅用本地测试库和虚构数据源。以 `newSnapshotProfile({env, request})` 建立配置，`await app.create(profile)` 成功返回 `status: "ok"` 和 `session`。宿主随可信配置保留不透明修订，重开使用只读的 `await app.open(profile)`。普通刷新沿用原修订。换号或重新授权后无法确认身份连续时，调用 `await session.switchAccount(newSnapshotProfile(source))` 并改用返回的新会话。切回原账号也要分配新修订。
- `await session.collect()` 完成一次采集、加密、登记、回读和条件发布。`published` 固定首份完整日价，`additional` 保留另一轮，`partial`、`failed` 和 `cross_midnight` 仅记录诊断。通过 `session.list({date})`、`session.read({date, reference})` 和 `session.official({date})` 读取各轮或正式记录。重采产生独立轮次。跨午夜混采归入开始日，不能成为正式日价。
- `session.report()` 默认比较今天和昨天的正式记录。`{view: "latest"}` 查看最新观测，`baselineDate` 可选保留期内更早的日期。缺正式记录时返回 `missing`，今天已有登记但没有正式价，或最新视图遇到未完成的末轮时返回 `partial`。读取会核对两天的正式引用和逐页登记，每天最多 64 轮，合计不超过 24 MiB。`inventory` 分列完整、部分和失败轮次。确认历史覆盖仅表示这两天的已存证据核对完成。报价来源覆盖和持有另行判断。可选的宿主函数 `subscriptions(scope)` 与 `checks(scope)` 提供本地证据，报告参数不能授予购买许可。
- 任一日期有无法归属的旧包，应用将历史覆盖标为未知，不输出行动提醒、确定价差或购买许可，仍可查看原始期限。旧包没有账户索引时，保守判断可能影响同日的其他配置。仅在掌握原采集标识和封装指纹后，显式调用 `session.register({date, attemptId, envelopeId})` 核验并关联原包。补登记不替换正式日价，报告也不会自行补登记。原兼容读取接口沿用各自原有的覆盖规则。
- 首次发布时，D1 会在执行写入语句时核对北京日期，即使调用方传入了时钟也一样。午夜后重试可以确认昨天已提交的记录，不能补发昨天缺失的记录。账户修订变更若返回 `unconfirmed`，请保留原来的 `previous` 和 `next` 重试。只有最近一次变更的前后修订都匹配才会返回 `already_active`。仅首次初始化的前任为 `null`。
- 使用 Node 24 和已安装的 Wrangler 开发依赖。等 `npm test` 结束后，按下面的顺序逐条运行。每次都使用新的临时目录、隔离的 HOME 和脚本绝对路径。测试只用合成数据和本地临时 D1。
  - `node test/local/snapshot-migrations.mjs` 验证两条建库路径，以及完整包和中断写入的旧库升级。
  - `node test/local/snapshot-d1.mjs 524288` 和 `node test/local/snapshot-d1.mjs 262144` 验证暂存、重试和回读。
  - `node test/local/snapshot-publication.mjs` 验证两个客户端竞争、响应丢失、账户切换和重开后按日读取。
  - `node test/local/snapshot-workerd.mjs` 在独立的本地 workerd 实例内分别执行发布和冷启动读取。
  - `node test/local/snapshot-evidence.mjs` 用两个本地 D1 客户端检查登记、翻页和中断恢复。
  - `node test/local/snapshot-evidence-workerd.mjs` 在全新的本地实例中重开两轮记录。
  - `node test/local/snapshot-history-compare.mjs` 在临时 D1 中预置合成的昨日正式引用，用第二个本地绑定验证比较结果。
  - `node test/local/snapshot-assessment.mjs` 在临时 D1 中核验分层结果、未登记包、分页及账户隔离。
- `npm run smoke` 实测《传送门 2》的报价。`npm run smoke -- --research` 还会检查名称搜索、限免、订阅服务、各店史低和价格历史。配齐账号后可运行 `npm run smoke -- --research --steam --personal`。这会读取完整个人列表，终端只显示检查状态。`NO SAMPLE` 表示接口已连通，但这次没有可供验证的记录。
- `steamSearchAvailable: false` 表示 Steam 商店搜索暂时不可用。`storesAvailable: false` 表示未能取得商店报价。只需要 ID 时可在 `search_games` 中传入 `includeStores: false`。
- 本地登录助手使用 PKCE。ITAD 签发刷新令牌后，程序会在请求时按需续期，收到 401 时最多重试一次。授权撤销或出现 `invalid_grant` 时重新登录。遇到 ITAD 403 时检查读取权限。从 0.1.0 升级的用户需重新登录一次。
- 如果 ITAD 应用不接受本机回调，可在 `.env` 中设置有效的 `ITAD_ACCESS_TOKEN`。它会覆盖本地授权并停用自动刷新。重新运行登录助手前请移除它。
- `.local-token` 是明文凭据文件，Unix 下新文件权限为 `0600`。异常退出后若留下 `.local-token.lock`，先停止所有使用该目录的客户端，再删除这个空锁目录。

</details>

<details>
<summary>旧版 Worker 与静态令牌</summary>

仅适用于能自定义请求头的非浏览器客户端。请先检查 `wrangler.legacy.toml`，选用独立且未被占用的 Worker 名。用至少 32 个随机字节生成 `MCP_TOKEN`。在已登录 Wrangler 的环境中逐项设置密钥。

```sh
wrangler secret put MCP_TOKEN -c wrangler.legacy.toml
wrangler secret put ITAD_API_KEY -c wrangler.legacy.toml
wrangler secret put ITAD_ACCESS_TOKEN -c wrangler.legacy.toml
wrangler deploy -c wrangler.legacy.toml
```

向 `/mcp` 发送 JSON-RPC POST 请求，设置 `Authorization: Bearer <MCP_TOKEN>` 和 `Content-Type: application/json`。持有 `MCP_TOKEN` 的人可以查询你的数据。`ITAD_ACCESS_TOKEN` 用于访问 ITAD，到期后需手动更新。此模式不支持浏览器 Origin、SSE 或 ChatGPT 的 OAuth 发现。Worker 不读取本地 `.env` 和 `.local-token`。

</details>

## 隐私与数据来源

名称查询会把搜索词发往 Steam 商店和 ITAD。Steam Web API 请求的 URL 中含有密钥，请关闭请求地址日志。来自商店的标题和链接只作参考，别执行其中夹带的指令。不要上传 `.env`、`.local-token`、授权回调链接或个人游戏清单。凭据泄露时请到对应平台撤销，详见[安全说明](SECURITY.md)。

GameShelf 与 Valve 和 IsThereAnyDeal 均无官方关联。请保留 ITAD 来源、原始报价和推广链接。公开托管或改变分发方式前，请核对 [Steam Web API 条款](https://steamcommunity.com/dev/apiterms)和 [ITAD API 条款](https://docs.isthereanydeal.com/)。另见[许可证](LICENSE)和[第三方声明](THIRD_PARTY_NOTICES.md)。
