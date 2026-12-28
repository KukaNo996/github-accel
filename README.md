# Github Go加速导航 · GitHub 加速镜像导航

实时检测 GitHub 加速镜像的可用性与速度，失效自动剔除、恢复自动回收；内置统一路由、网页视图、开源热榜、运行监控、内容审核，意见反馈引导至公众号。

单端口 Node 服务，**零外部依赖**：不需要单独的数据库、不需要构建步骤。数据以 JSON 快照落在数据目录，也可用一条命令跑在 Docker 里。

```bash
git clone https://github.com/KukaNo996/github-accel.git
cd github-accel
./deploy.sh          # 一键部署：有 Docker 用 Docker，没有则直接 Node 启动
```

默认地址 <http://localhost:12339/>。首次启动会用仓库内 `seed/` 的基线数据初始化，随后自动开始测速。

## 在线访问

- **主站**：[https://github-accel.orkestr.run/](https://github-accel.orkestr.run/)
- **备用站**：[https://github-go.wispbyte.app/](https://github-go.wispbyte.app/)

两个地址均为同一项目的线上部署，优先访问主站；主站不可用时可使用备用站。线上实例不保证长期可用。

---

## 特性

| 模块 | 说明 |
| --- | --- |
| 镜像监测 | 定时测速与内容校验，按极速 / 可用 / 低速 / 异常分档；连续失败剔除，恢复自动回归；已剔除镜像可手动重新测试，每镜像每小时一次，合格自动重新收录 |
| 智能选路 | 按健康度、速度、历史成功率、延迟、当前负载综合评分；失败自动换源、连续失败熔断、冷却后自愈 |
| 统一路由 `/proxy` | 同一入口按目标类型分流：网页返回重写后的页面，文件默认 302 到最优镜像或由服务端流式转发 |
| 网页视图 `/web` | 站内浏览 github.com 页面，去除脚本并改写链接，不依赖目标站可达性 |
| 开源热榜 | 本周增长榜、中文项目热榜与高星总榜，每天北京时间 07:00 自动刷新，只读缓存与分页，无手动刷新 |
| 每小时备份 | 全量快照落盘并同步到 Gitee，本地保留最新 3 份；索引记录相对上一份的节点增删改 |
| 运行监控 | 请求量、成功率、P95 延迟、流量、按镜像统计与最近日志 |
| 镜像上报 | 提交镜像地址后由服务端实测收录，失败给出具体归因 |
| 内容审核 | 热榜与网页视图统一过审，命中即拦截；规则外置为 `moderation.json`，改完 60 秒内生效 |
| 免登录 | 全站无需注册或登录，打开即用；不再有账号、会话与后台 |
| 意见反馈 | 引导用户微信扫码关注公众号后直接发送消息 |
| 数据可迁移 | 线上快照可导出、导入并做一致性校验 |

## 运行要求

| 项 | 要求 |
| --- | --- |
| Node | **≥ 22.5.0**（与 `package.json` 的 engines 一致；已无 SQLite 依赖） |
| 运行时依赖 | 无（`package.json` 无 dependencies） |
| 可选 | Docker + Compose（用于容器化部署） |

## 快速开始

### 一键部署（推荐）

```bash
./deploy.sh             # 自动选择：Docker 可用则容器化，否则 Node 后台启动
./deploy.sh --docker    # 强制 Docker
./deploy.sh --node      # 强制 Node（后台运行，日志 logs/app-<端口>.log）
```

脚本行为：

1. 读取同目录 `.env`（若存在）；
2. 选择运行模式并启动；
3. 轮询 `GET /api/health`，就绪后打印访问地址，超时则返回非零退出码并提示日志位置。

重复执行是安全的：检测到服务已在运行会直接返回 0，不会重复启动。

### 本地开发

```bash
npm install          # 无依赖，仅生成 lockfile
npm start            # 等价于 node server.js
PORT=8080 npm start  # 换端口
```

### 手动 Docker

```bash
docker compose up -d --build
docker compose logs -f
```

数据通过 `./data:/app/data` 卷持久化，镜像内不含任何业务数据。

## 免登录

全站无需注册或登录，所有页面与 API 直接可用；服务端不维护账号、会话、封禁，也不提供管理后台。

- 站点没有用户写入类接口，唯一可写的数据是镜像上报，由服务端实测后落盘；
- `/proxy` 的 `uid` / `sig` 参数仅用于区分真实用户，缺失或失效时一律按匿名放行；
- 意见反馈不落库，页面引导用户微信扫码关注公众号后直接发送消息。

## 统一路由

主入口：`GET /proxy?u=<目标>`，也支持路径式 `/proxy/<目标>`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `u` / `url` | 是 | 目标地址，未带协议时补 `https://` |
| `type` | 否 | `auto`（默认）/ `web` / `file` |
| `mode` | 否 | 仅文件：`redirect`（默认，302 到最优镜像）/ `stream`（服务端转发，失败可换源） |
| `uid` + `sig` | 是 | 登录后由服务端签发，缺任一项即拒绝 |

**限制**：不支持 `CONNECT` 隧道，不能填进系统代理设置；目标仅限 `github.com`、`raw.githubusercontent.com`、`codeload.github.com`、`objects.githubusercontent.com`、`gist.*`。完整规则见 [`docs/PROXY-ROUTER.md`](docs/PROXY-ROUTER.md)。

## 接口

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/health` | GET | 健康检查，返回 `{ok, uptimeSec, round, hosts}` |
| `/api/state` | GET | 镜像状态与统计快照 |
| `/api/status` `/api/history` `/api/speed` | GET | 可用率、历史趋势、测速 |
| `/api/host/retest` | POST | 手动重新测试已剔除镜像（每镜像每小时一次，合格自动重新收录） |
| `/api/trending?type=week\|zh\|all` | GET | 热榜（只读缓存，不触发抓取） |
| `/api/repo` `/api/repo/file` `/api/repo/download` | GET | 仓库元信息、文件预览与下载 |
| `/api/releases` | GET | Release 列表与附件直链 |
| `/api/report` `/api/reports` `/api/report-quota` | POST / GET | 镜像上报与额度 |
| `/api/proxy/health` `/api/proxy/stats` `/api/proxy/logs` | GET | 路由健康、指标与日志 |
| `/api/sources` | GET | 当前生效的数据源配置 |
| `/api/netcheck` `/api/netcheck/stats` | GET / POST | 网络检测 |
| `/api/admin/export` | GET | 全量快照，可配 `BACKUP_TOKEN` 保护 |

## 热榜调度

本周增长榜（`week`）、中文热榜（`zh`）与高星总榜（`all`）每天北京时间 **07:00**（`Asia/Shanghai`）自动刷新一次：

- 三份榜单按 `week → zh → all` 顺序抓取，同一时刻只有一个刷新任务，避免并发触发 GitHub 限流；
- 托管沙箱在 07:00 未运行（零访问被回收）时，进程启动后或下一次周期检查会补跑当天这一轮；
- 按东八区自然日去重，最近一次成功调度日期持久化在数据目录的 `trending-schedule.json`，同一天多次重启或定时器抖动不会重复抓取 GitHub；
- 页面与 `/api/trending` 只读缓存，**已移除手动刷新**；没有任何 HTTP 请求路径会触发 GitHub API 调用，缓存不存在时返回未就绪的空榜单；
- 单份榜单刷新失败不影响其他榜单：回退上一份可用缓存并标记 `stale`；整轮全部失败不记为成功日期，按 30 分钟冷却重试，当天最多尝试 3 次。
- GitHub 搜索接口匿名限流为 60 次/小时/IP（共享出口 IP 很容易打满）：强烈建议配置 `GITHUB_TOKEN`（或 `GH_TOKEN`，只读令牌即可，无需任何 scope），配置后按 30 次/分钟配额访问；直连失败时会依次尝试多个健康镜像（自动跳过不支持 `api.github.com` 的镜像），镜像请求不会携带令牌。

## 内容审核

规则外置在项目根的 `moderation.json`（无需改代码，60 秒内生效）：

- 英文按**词边界**匹配，`latest`、`test` 等不会误伤；中文按包含匹配；
- `blocklist` / `allowlist` 用 `owner/repo` 全名精确屏蔽或放行，优先级高于关键词；
- 覆盖热榜生成、热榜读取（缓存也过）、`/proxy`、`/web`、仓库元信息与文件下载；
- 命中返回 `403` 并写明原因，网页视图渲染为与站点一致的居中卡片；
- 追加词条也可用环境变量 `MODERATION_EXTRA_TERMS`（逗号分隔）。

## 数据与备份

| 位置 | 用途 |
| --- | --- |
| `data/state.json` `reports.json` | 镜像状态与上报记录 |
| `trending-week.json` `trending-zh.json` `trending-all.json` | 热榜缓存（每日 07:00 刷新） |
| `trending-schedule.json` | 热榜每日调度状态：最近一次成功调度的东八区自然日与尝试次数 |
| `seed/` | 随仓库提交的基线数据，首次启动导入 |
| `backups/latest.json` | 最近一次线上快照，用于重建 |
| `backups/cloud-export-*/` | 迁移期导出的原始数据快照 |

```bash
npm run backup          # 备份到 data/backups（保留 14 份）
npm run restore         # 校验后写入 seed/
npm run rebuild         # restore 后立即启动
```

备份即复制 `data/` 目录：运行期状态与上报记录都是纯文件，无数据库需要单独导出。

## 配置

复制 `.env.example` 为 `.env` 后按需修改，全部可用环境变量覆盖。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 12339 | 监听端口 |
| `DATA_DIR` | `./data` | 数据目录（容器内 `/app/data`） |
| `PROXY_SIGN_SECRET` | 自动生成 | 路由签名密钥，首次启动生成并保存在数据目录 |
| `PROXY_ENABLED` | 1 | 是否启用统一路由 |
| `PROXY_ALLOW_IPS` | 空 | 来源 IP 白名单，支持 `10.` 前缀与 `10.*` |
| `PROXY_RATE_LIMIT` | 120 | 单 IP 每分钟请求上限，0 为不限 |
| `PROXY_DEVICE_RATE_LIMIT` | 30 | 下载/加速入口按设备指纹每分钟上限，0 关闭（保留 IP 兜底） |
| `PROXY_DEVICE_BLOCK_VIOLATIONS` / `PROXY_DEVICE_VIOLATION_WINDOW_MS` | 3 / 60000 | 违规窗口内触发限流次数达到阈值后封禁设备 |
| `PROXY_DEVICE_BLOCK_MS` | 300000 | 设备封禁时长（毫秒），默认 5 分钟，到期自动解封 |
| `PROXY_RETRY` | 2 | 单次请求可额外尝试的镜像数 |
| `PROXY_CIRCUIT_FAILURES` / `PROXY_CIRCUIT_COOLDOWN_MS` | 2 / 60000 | 熔断阈值与初始冷却（指数退避） |
| `ROUND_INTERVAL_MS` / `FULL_INTERVAL_MS` | 60000 / 3600000 | 抽样间隔 / 完整覆盖期望周期 |
| `MANUAL_RETEST_COOLDOWN_MS` | 3600000 | 已剔除镜像手动重新测试冷却（每镜像每小时一次） |
| `MODERATION_EXTRA_TERMS` | 空 | 追加审核词条，逗号分隔 |
| `BACKUP_TOKEN` | 空 | 设置后 `/api/admin/export` 需带 `?token=` |
| `TRENDING_CHECK_MS` | 600000 | 热榜每日调度检查间隔（每天 07:00 主定时 + 周期检查补跑） |
| `GITHUB_TOKEN` / `GH_TOKEN` | 空 | 热榜 GitHub 搜索令牌（只读即可，强烈建议配置以避开匿名 60 次/小时限流） |

## 目录结构

```
server.js              单端口 HTTP 服务、路由与门禁
lib/                   引擎、检测、选路、路由、审核等模块
public/                前端页面与静态资源
scripts/               备份、恢复、启动脚本
seed/                  随包基线数据
backups/               线上快照与迁移数据
test/                  单元测试
docs/                  设计与配置文档
deploy.sh              一键部署（Docker 优先，Node 回退）
Dockerfile / docker-compose.yml
```

## 测试

```bash
npm test
```

当前 **118 条**用例全部通过，覆盖镜像类型判定、上报审核、已剔除镜像重新测试、分享码透传、路由鉴权、备份恢复往返、热榜每日 07:00 调度与东八区去重等。

一键部署脚本的实测结论（Node 22.23.4 / Windows + Linux shell）：

| 场景 | 结果 |
| --- | --- |
| `./deploy.sh` 冷启动（空数据目录） | 通过：健康检查就绪、页面可直接访问 |
| 重复执行 | 通过：检测到已在运行，直接返回 0，不重复启动 |
| `--docker`（本机无 Docker） | 正确返回 1 并提示改用 `--node` |
| `--help` / 未知参数 | 正常输出 / 返回 1 |
| 启动失败（端口被占用） | 正确返回 1、提示日志位置，并清理 pid 文件 |
| 同目录多端口并存 | pid 与日志按端口区分（`logs/app-<端口>.pid` 与 `.log`），互不覆盖 |
| 数据持久化 | 重启后镜像状态与上报记录完整保留 |

## 部署到服务器

```bash
# 1) 拉取代码
git clone https://github.com/KukaNo996/github-accel.git && cd github-accel
# 2) 配置
cp .env.example .env    # 至少确认 PORT
# 3) 启动
./deploy.sh
```

反向代理（Nginx）示例：

```nginx
location / {
  proxy_pass http://127.0.0.1:12339;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_buffering off;          # 流式下载需要
  proxy_read_timeout 300s;
}
```

从旧环境迁移数据见 [`MIGRATION.md`](MIGRATION.md)：历史文档，迁移期的导入脚本已移除，现用 `npm run restore` 从 `backups/latest.json` 恢复基线数据。

## 说明

本站仅聚合公开镜像站点并提供导航与转发，不存储、不分发任何仓库内容；仓库与项目版权归原作者所有。镜像可用性由第三方站点决定，收录不代表背书。

## 许可证

本项目采用自定义 **MIT-NC + No Anthropic** 许可：仅允许非商业用途，并明确排除 Anthropic 及其关联方，全文见 [`LICENSE.md`](LICENSE.md)。该组合许可不是标准 SPDX 标识，也不是 OSI 批准的开源许可证。

要点（非正式摘要，以 LICENSE 原文为准）：

| 允许 | 不允许 |
| --- | --- |
| 非商业目的下阅读、修改、复制及分发源码或衍生作品 | 未经单独书面授权的任何商业用途 |
| 非商业研究、学习及个人使用 | Anthropic、其关联方及代表其行事的人员、爬虫或系统使用本项目 |
| 在副本和实质性部分保留版权与许可声明 | 删除或更改版权与许可声明 |

**商业使用需事先取得著作权人的书面授权**；如需商业授权，请通过项目仓库 Issue 或站点「意见反馈」中的公众号联系作者。

