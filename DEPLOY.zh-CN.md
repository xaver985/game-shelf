# 在手机上部署 GameShelf

[English](DEPLOY.md) · [手动部署和升级](ACCESS.md)

适用于新建个人服务。准备一个已接入 Cloudflare 的域名、GitHub 或 GitLab 账号，以及密码管理器。已有服务请保留原 D1 和 VAULT_KEY，不要用按钮覆盖。

**1.5.3** 的模板连接到默认 15 个工具。获准启用后，托管站点用 `HISTORY_MODE=read` 在 Access 验证后提供 18 个工具。仅 `daily` 模式同时接收定时采集事件。默认模板不安装 Cron。需要在部署时管理启停的所有者须先核对目标和全部其他任务，按[清单样例](history.example.env)准备私有配置。单改模式不会撤销旧触发器。按钮取公开仓库当前内容，使用前请核实源码版本。参阅[升级预检与回滚](docs/history-release.zh-CN.md)。

![部署流程示意图](docs/setup-zh.svg)

## 1. 先设置访问权限

在 Cloudflare Zero Trust 的 Access 应用列表中添加 Self-hosted 应用。选一个空闲的专用子域名，例如 `games.example.org`，保护整个域名，路径留空。将 Allow 策略限制为自己的邮箱，移除其他允许和绕过规则。所有能进入的人共用同一个游戏账户。

在 Advanced settings 开启 Managed OAuth 和动态客户端注册。Allowed redirect URIs 填 MCP 客户端显示的精确回调地址。保存后记下应用的 AUD 和团队域名。

## 2. 创建服务

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)

登录 Cloudflare，选择自己的代码托管账号，创建独立仓库、Worker 和 D1。数据库绑定名保留 `DB`。部署命令用 `npm run deploy`，它会先应用 D1 迁移。若界面只显示 `wrangler deploy`，请手动改为上述命令。

| 字段 | 填写内容 |
| --- | --- |
| PUBLIC_ORIGIN | 如 `https://games.example.org`，末尾不带斜杠 |
| ACCESS_TEAM_DOMAIN | 如 `my-team.cloudflareaccess.com`，不带协议 |
| ACCESS_AUD | 刚才保存的 Access 应用 AUD |
| VAULT_KEY | 用密码管理器生成 64 位随机英文字母和数字，作为 Secret 填写并单独备份 |

不要把密钥提交到 Git。如果部署页没显示 VAULT_KEY，在 Worker 设置中的 Variables and Secrets 添加同名 Secret，再部署。不要把 Steam 或 ITAD 凭据填到构建变量里。

## 3. 绑定域名并验证

打开 Worker 的 Settings → Domains & Routes → Add → Custom Domain，填写第一步的子域名。保留 workers.dev 与预览地址的禁用状态。用无痕窗口访问该域名下的 `/setup`，应出现 Access 登录或拒绝访问。若匿名访问能看到配置表单，请先修正访问策略。

## 4. 连接游戏账户

本人登录后打开 `/setup`。顶部检查 Access、D1 和密钥。复制页面显示的 `/itad/callback` 完整地址，到 [ITAD](https://isthereanydeal.com/apps/) 注册自己的应用。此处的回调和第一步的客户端回调用途不同。

填写 17 位 Steam ID、[Steam API 密钥](https://steamcommunity.com/dev/apikey) 和 ITAD 的三个字段。保存并连接 ITAD，点击检查连接。Steam 愿望单需公开。最后把页面底部的 `/mcp` 完整地址添加到客户端。

## 排查

- 访问返回 401 时，核对登录邮箱、团队域名、AUD 和访问域名。
- 出现 DB 绑定错误时，确认部署日志有 D1 迁移步骤，且 Worker 绑定的是目标数据库。
- 已有数据库无法解密时，恢复原密钥。重新生成密钥无法恢复旧数据。
- 分享报错前遮住域名、令牌和回调参数。

[Cloudflare 部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/) · [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
