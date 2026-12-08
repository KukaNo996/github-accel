# 加速导航 · GitHub 加速镜像导航

实时检测 GitHub 加速镜像的可用性与速度，失效自动剔除、恢复自动回收；内置统一路由、网页视图、开源热榜、运行监控、内容审核、意见反馈与管理后台。

单端口 Node 服务，**零外部依赖**：不需要单独的数据库、不需要构建步骤。数据落在本地 SQLite（Node 内置 `node:sqlite`），也可用一条命令跑在 Docker 里。

```bash
git clone https://github.com/KukaNo996/github-accel.git
cd github-accel
./deploy.sh          # 一键部署：有 Docker 用 Docker，没有则直接 Node 启动
```

默认地址 <http://localhost:12339/>。首次启动会用仓库内 `seed/` 的基线数据初始化，随后自动开始测速。

---

## 特性

| 模块 | 说明 |
| --- | --- |
| 镜像监测 | 定时测速与内容校验，按极速 / 可用 / 低速 / 异常分档；连续失败剔除，恢复自动回归 |
| 智能选路 | 按健康度、速度、历史成功率、延迟、当前负载综合评分；失败自动换源、连续失败熔断、冷却后自愈 |
| 统一路由 `/proxy` | 同一入口按目标类型分流：网页返回重写后的页面，文件默认 302 到最优镜像或由服务端流式转发 |
| 网页视图 `/web` | 站内浏览 github.com 页面，去除脚本并改写链接，不依赖目标站可达性 |
| 开源热榜 | 本周增长榜与高星总榜，带缓存与分页 |
| 运行监控 | 请求量、成功率、P95 延迟、流量、按镜像统计与最近日志 |
| 镜像上报 | 提交镜像地址后由服务端实测收录，失败给出具体归因 |
| 内容审核 | 热榜与网页视图统一过审，命中即拦截；规则外置为 `moderation.json`，改完 60 秒内生效 |
| 账号体系 | 全站需登录；邮箱 + 密码，密码 `scrypt` 加盐哈希，会话为 HttpOnly Cookie |
| 意见反馈 | 用户提交反馈并查看处理进度与管理员回复 |
| 管理后台 | 反馈列表 / 详情 / 回复与状态流转、用户封禁与解封、数据源增删启停 |
| 封禁拦截 | 被封禁用户访问任意页面统一返回「无访问权限」，接口返回 `USER_BANNED` |
| 数据可迁移 | 线上快照可导出、导入并做一致性校验 |

## 运行要求

| 项 | 要求 |
| --- | --- |
| Node | **≥ 22.5.0**（内置 SQLite 需 `--experimental-sqlite`，启动脚本已自动带上） |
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
npm start            # 等价于 node --experimental-sqlite server.js
PORT=8080 npm start  # 换端口
```

### 手动 Docker

```bash
docker compose up -d --build
docker compose logs -f
```

数据通过 `./data:/app/data` 卷持久化，镜像内不含任何业务数据。

## 账号与权限

首次打开站点会强制登录/注册；除健康检查与登录相关接口外，所有页面与 API 都要求有效会话。

| 角色 | 获得方式 | 权限 |
| --- | --- | --- |
| 普通用户 | 注册邮箱 + 密码（≥8 位） | 浏览与使用站点、提交并查看自己的反馈 |
| 管理员 | `ADMIN_EMAILS` 指定，或**首个注册用户自动成为管理员** | 反馈回复与状态流转、用户封禁/解封、数据源配置 |

要点：

- 会话 Cookie 名 `ga_session`，`HttpOnly` + `SameSite=Lax`，服务端建会话、可随时吊销；
- 路由地址使用登录身份签发的一次性票据换取 `uid + HMAC 签名`，缺凭据返回 `401 AUTH_REQUIRED`，签名不符或被换用他人 `uid` 返回 `401 AUTH_INVALID`；
- 所有写操作的归属字段（`owner_id`）由服务端强制填充，前端无法伪造。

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
| `/api/health` | GET | 健康检查（免登录），返回 `{ok, uptimeSec, round, hosts}` |
| `/api/auth/register` `/api/auth/login` `/api/auth/logout` | POST | 注册 / 登录 / 退出 |
| `/api/auth/me` `/api/auth/password` | GET / POST | 当前用户、修改密码 |
| `/api/db/<表>` | GET / POST / PATCH / DELETE | 通用数据接口，按表做行级权限（反馈、回复、票据、数据源、用户状态） |
| `/api/state` | GET | 镜像状态与统计快照 |
| `/api/status` `/api/history` `/api/speed` | GET | 可用率、历史趋势、测速 |
| `/api/trending?type=week\|all` | GET | 热榜 |
| `/api/repo` `/api/repo/file` `/api/repo/download` | GET | 仓库元信息、文件预览与下载 |
| `/api/releases` | GET | Release 列表与附件直链 |
| `/api/report` `/api/reports` `/api/report-quota` | POST / GET | 镜像上报与额度 |
| `/api/proxy/health` `/api/proxy/stats` `/api/proxy/logs` | GET | 路由健康、指标与日志 |
| `/api/proxy/grant` | POST | 用一次性票据换取 `uid + 签名` |
| `/api/session` | GET / POST / DELETE | 会话状态查询、兼容旧登录流程、退出 |
| `/api/sources` | GET | 当前生效的数据源配置 |
| `/api/netcheck` `/api/netcheck/stats` | GET / POST | 网络检测 |
| `/api/admin/export` | GET | 全量快照，可配 `BACKUP_TOKEN` 保护 |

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
| `data/app.db` | SQLite 主库（用户、会话、反馈、封禁、数据源、票据） |
| `data/state.json` `reports.json` | 镜像状态与上报记录 |
| `seed/` | 随仓库提交的基线数据，首次启动导入 |
| `backups/latest.json` | 最近一次线上快照，用于重建 |
| `backups/cloud-export-*/` | 迁移期导出的原始数据快照 |

```bash
npm run backup          # 备份到 data/backups（保留 14 份）
npm run restore         # 校验后写入 seed/
npm run rebuild         # restore 后立即启动
```

备份即复制 `data/` 目录；WAL 模式下建议停机备份，或用 `sqlite3 data/app.db ".backup out.db"`。

## 配置

复制 `.env.example` 为 `.env` 后按需修改，全部可用环境变量覆盖。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 12339 | 监听端口 |
| `DATA_DIR` | `./data` | 数据目录（容器内 `/app/data`） |
| `ADMIN_EMAILS` | 空 | 管理员邮箱，逗号分隔；留空时首个注册用户自动成为管理员 |
| `PROXY_SIGN_SECRET` | 自动生成 | 路由签名密钥，首次启动生成并保存在数据目录 |
| `PROXY_ENABLED` | 1 | 是否启用统一路由 |
| `PROXY_ALLOW_IPS` | 空 | 来源 IP 白名单，支持 `10.` 前缀与 `10.*` |
| `PROXY_RATE_LIMIT` | 120 | 单 IP 每分钟请求上限，0 为不限 |
| `PROXY_RETRY` | 2 | 单次请求可额外尝试的镜像数 |
| `PROXY_CIRCUIT_FAILURES` / `PROXY_CIRCUIT_COOLDOWN_MS` | 2 / 60000 | 熔断阈值与初始冷却（指数退避） |
| `ROUND_INTERVAL_MS` / `FULL_INTERVAL_MS` | 60000 / 3600000 | 抽样间隔 / 完整覆盖期望周期 |
| `MODERATION_EXTRA_TERMS` | 空 | 追加审核词条，逗号分隔 |
| `BACKUP_TOKEN` | 空 | 设置后 `/api/admin/export` 需带 `?token=` |

## 目录结构

```
server.js              单端口 HTTP 服务、路由与门禁
lib/                   引擎、检测、选路、路由、审核等模块
lib/standalone/        SQLite 数据层、自有账号体系、/api/auth 与 /api/db
public/                前端页面与静态资源
scripts/               备份、恢复、迁移导入、启动脚本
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

当前 **78 条**用例全部通过，覆盖镜像类型判定、上报审核、分享码透传、路由鉴权、备份恢复往返等。

一键部署脚本的实测结论（Node 22.23.4 / Windows + Linux shell）：

| 场景 | 结果 |
| --- | --- |
| `./deploy.sh` 冷启动（空数据目录） | 通过：自建库、健康检查就绪、首个用户自动成为管理员 |
| 重复执行 | 通过：检测到已在运行，直接返回 0，不重复启动 |
| `--docker`（本机无 Docker） | 正确返回 1 并提示改用 `--node` |
| `--help` / 未知参数 | 正常输出 / 返回 1 |
| 启动失败（端口被占用） | 正确返回 1、提示日志位置，并清理 pid 文件 |
| 同目录多端口并存 | pid 与日志按端口区分（`logs/app-<端口>.pid` 与 `.log`），互不覆盖 |
| 数据持久化 | 重启后用户、反馈、镜像数据完整保留 |

## 部署到服务器

```bash
# 1) 拉取代码
git clone https://github.com/KukaNo996/github-accel.git && cd github-accel
# 2) 配置
cp .env.example .env    # 至少设置 ADMIN_EMAILS 与 PORT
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

从旧环境迁移数据见 [`MIGRATION.md`](MIGRATION.md)：`npm run migrate -- <快照目录>` 导入并输出 `consistent` 校验结果，重复执行不会产生重复行。

## 说明

本站仅聚合公开镜像站点并提供导航与转发，不存储、不分发任何仓库内容；仓库与项目版权归原作者所有。镜像可用性由第三方站点决定，收录不代表背书。
