# Github Go · GitHub 加速镜像导航

实时检测 GitHub 加速镜像的可用性与速度，失效自动剔除、恢复自动重新收录；内置统一代理入口、网页代理、开源热榜与服务状态监控。

单端口 Node 服务，无外部依赖（不需要数据库、不需要构建步骤），克隆即可运行。

## 功能

| 模块 | 说明 |
| --- | --- |
| 镜像监测 | 定时测速与内容校验，按极速 / 可用 / 低速 / 异常分档，连续失败剔除、恢复自动回归 |
| 统一代理 `/proxy` | 同一入口按目标类型分流：网页返回重写后的页面，文件默认 302 到最优镜像或流式转发 |
| 智能选路 | 按健康度、速度、历史成功率、延迟、当前负载综合评分；失败自动切换、连续失败熔断、冷却后自动恢复 |
| 网页代理 | 站内浏览 github.com 页面，去除脚本并改写链接，不依赖目标站可达性 |
| 开源热榜 | 本周增长榜与高星总榜，带缓存与分页 |
| 运行监控 | 代理请求量、成功率、P95 延迟、流量、按镜像统计与最近日志 |
| 镜像上报 | 提交镜像地址后由服务端实测收录，失败给出具体归因与建议 |
| 数据可迁移 | 线上快照可导出、导入并一键重建站点 |

## 快速开始

```bash
git clone <repo>
cd github-accel
node server.js        # 默认监听 3000，可用 PORT 覆盖
```

打开 <http://localhost:3000/>。首次启动会用仓库内 `seed/` 的基线数据初始化。

需要与线上一致的数据时：

```bash
npm run restore       # 把 backups/latest.json 写入 seed/
npm start
```

或一步完成：`npm run rebuild`。

## 统一代理入口

`/proxy` 是统一入口（`/p` 为兼容别名），支持四种目标传入方式，任选其一：

| 形态 | 示例 | 适用 |
| --- | --- | --- |
| 根路径前缀 | `/https://github.com/jqlang/jq` | gh-proxy、gitmirror 等「镜像地址 + 原链接」用法，替换域名即可 |
| 路径式 | `/proxy/https%3A%2F%2Fgithub.com%2Fjqlang%2Fjq` | 客户端只能拼接路径时 |
| 查询参数 | `/proxy?u=<编码目标>`，`url`、`q` 为别名 | 可拼接查询串的客户端 |
| 代理式请求行 | `GET https://github.com/... HTTP/1.1` | 使用 absolute-form 的客户端 |

附加参数：`mode=stream` 由服务端转发（失败可在服务端换源）；`type=web|file` 显式声明类型；`token` 在启用鉴权时使用。

**限制**：不支持 `CONNECT` 隧道，因此不能作为系统级 HTTP/SOCKS 代理使用；目标仅限 `github.com`、`raw.githubusercontent.com`、`codeload.github.com`、`objects.githubusercontent.com`、`gist.*`。

## 接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/state` | 镜像状态与统计快照 |
| `GET /api/status` | 服务可用率、历史趋势 |
| `GET /api/trending?type=week\|all` | 热榜数据 |
| `GET /api/repo?repo=owner/name` | 仓库元信息与文件列表 |
| `GET /api/repo/file` `GET /api/repo/download` | 文件预览 / 文件下载 |
| `GET /api/releases` | Release 列表与附件直链 |
| `POST /api/report` | 上报镜像（服务端实测后收录） |
| `GET /api/reports` `GET /api/report-quota` | 上报记录与额度 |
| `GET /api/netcheck` `POST /api/netcheck/report` | 网络检测 |
| `GET /api/proxy/health` `stats` `logs` | 代理健康、指标与日志 |
| `GET /api/admin/export` | 全量快照（镜像状态 + 上报记录），可配 `BACKUP_TOKEN` 保护 |
| `GET /api/public/catalog.json` | 公开镜像目录快照 |

## 数据与备份

| 位置 | 用途 |
| --- | --- |
| `seed/` | 随仓库提交的初始数据，首次启动或沙箱重建时导入 |
| `data/` | 本地调试与脚本工作区（已忽略，不参与部署） |
| 系统临时目录 `github-accel-data/` | 运行期数据，发布新版本不会覆盖；可用 `DATA_DIR` 指定 |
| `backups/latest.json` | 最近一次线上快照，用于重建 |

```bash
npm run backup          # 备份线上快照到 data/backups（保留 14 份）
npm run backup:archive  # 备份并归档到 GitHub 的 backups/latest.json
npm run restore         # 校验后写入 seed/，发布即重建
```

`backup` 与 `archive` 内置重试：拉取遇网络抖动 / 5xx 重试两次；推送失败按「常规 → HTTP/1.1 → 绕过本地代理直连」逐级降级。

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 3000 | 监听端口 |
| `DATA_DIR` | 系统临时目录 | 运行期数据目录 |
| `ROUND_INTERVAL_MS` / `FULL_INTERVAL_MS` | 60000 / 3600000 | 抽样间隔 / 完整覆盖的期望周期 |
| `FULL_SHARD_PERCENT` | 20 | 每批检测的节点占比（5–100） |
| `FULL_SHARD_INTERVAL_MS` | 600000 | 分片推进间隔（默认 10 分钟一批） |
| `HOST_MIN_GAP_MS` | 1800000 | 同一节点两次完整检测的最小间隔 |
| `PROXY_ENABLED` | 1 | 是否启用统一代理 |
| `PROXY_TOKEN` | 空 | 代理访问令牌，空表示不校验 |
| `PROXY_ALLOW_IPS` | 空 | 来源 IP 白名单，支持 `10.` 前缀与 `10.*` |
| `PROXY_RATE_LIMIT` | 120 | 单 IP 每分钟请求上限 |
| `PROXY_RETRY` | 2 | 单次请求可额外尝试的镜像数 |
| `PROXY_CIRCUIT_FAILURES` / `PROXY_CIRCUIT_COOLDOWN_MS` | 2 / 60000 | 熔断阈值与初始冷却（指数退避，上限 5 分钟） |
| `BACKUP_TOKEN` | 空 | 设置后 `/api/admin/export` 需带 `?token=` |
| `CLOUD_ENDPOINT` `CLOUD_PUBLISHABLE_KEY` `CLOUD_INGEST_TOKEN` | 空 | 可选的云同步，未配置则仅本地快照 |

完整代理说明见 [`docs/PROXY-ROUTER.md`](docs/PROXY-ROUTER.md)，部署与迁移见 [`DEPLOY.md`](DEPLOY.md)。

## 目录结构

```
server.js          单端口 HTTP 服务与路由
lib/               引擎、检测、代理路由、存储等模块
public/            前端页面与静态资源
scripts/           backup.js / restore.js
seed/              随包基线数据
backups/           线上快照归档
test/              单元测试
docs/              设计与配置文档
```

## 测试

```bash
npm test
```

覆盖镜像类型判定、上报审核、分享码透传、备份恢复往返等，当前 70 条用例。

## 说明

本站仅聚合公开的镜像站点并提供导航，不存储、不分发任何仓库内容；仓库与项目版权归原作者所有。镜像可用性由第三方站点决定，收录不代表背书。
