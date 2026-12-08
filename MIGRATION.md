# 从 WorkBuddy 迁移到独立部署

> 历史文档：迁移期引入的自有账号体系与 SQLite 数据层（`lib/standalone/*`、`/api/auth/*`、`/api/db/*`）
> 已在后续「全站免登录」改造中整体移除，本文仅作当时改造过程的记录，命令与接口已不适用。

本文说明如何把本项目从 WorkBuddy 平台迁出，在自有服务器上独立运行，业务功能保持不变。

## 一、改造范围

| 原依赖 | 迁移后 |
|---|---|
| WorkBuddy 云服务 Auth（邮箱/微信/WorkBuddy 账号） | 自有邮箱+密码账号体系，`scrypt` 加盐哈希，HttpOnly 会话 Cookie |
| 云数据库（PostgREST + 行级策略） | 本地 SQLite（Node 内置 `node:sqlite`），权限在服务端判定 |
| 前端云 SDK（`@tencent-ai/workbuddy-cloud-sdk`） | 移除，改为本站 `/api/auth/*` 与 `/api/db/*` |
| 平台网关分享码 / 保留域名 / 发布态 | 不再需要，直接由自有端口对外服务 |
| 云函数 / 云存储 / LLM | 本项目未使用，无迁移项 |

保留不变：镜像导航、测速监测、统一路由（`/proxy`）、内容审核、热榜、反馈与后台、数据源配置。

## 二、关键改动点

新增：

- `lib/standalone/db.js` — SQLite 建表与通用查询（select/insert/update/delete/upsert）
- `lib/standalone/auth.js` — 注册、登录、会话、管理员、封禁、改密
- `lib/standalone/api.js` — `/api/auth/*` 与 `/api/db/<table>`，含服务端行级权限
- `lib/appdb.js` — 改为读本地库（管理员、封禁、数据源）
- `scripts/export-cloud.mjs` / `scripts/import-migrated.mjs` — 数据导出与导入 + 一致性校验
- `Dockerfile` / `docker-compose.yml` / `deploy.sh` / `scripts/start.sh` — 一键部署

修改：

- `server.js` — 会话改读本地 Cookie；新增独立接口挂载；票据改为本地校验；`/api/health` 免登录
- `public/app.js` — 移除云 SDK；新增 `DB` 适配器（沿用 `from().select()` 写法）；登录/注册/登出改调本站接口
- `public/index.html` — 移除 SDK 脚本；登录弹层改为邮箱密码；验证码入口隐藏
- `package.json` — `start/dev` 带 `--experimental-sqlite`

## 三、数据模型

| 表 | 用途 |
|---|---|
| `users` | 账号（id / email / password_hash） |
| `sessions` | 会话令牌与过期时间 |
| `admins` | 管理员白名单 |
| `user_status` | 封禁标记与原因 |
| `feedbacks` / `feedback_replies` | 反馈与回复 |
| `data_sources` | 数据源配置 |
| `proxy_tickets` | 路由凭据的一次性票据 |

## 四、数据迁移步骤

1. 导出（在原环境执行，需要云端可访问）：

```bash
node scripts/export-cloud.mjs
# 输出到 backups/cloud-export-<时间>/
```

2. 导入（在目标服务器执行）：

```bash
npm run migrate -- backups/cloud-export-<时间>/
```

脚本会打印导入行数与一致性校验结果（`verify.consistent: true`）。

**映射说明**：

- 反馈内容、状态、回复、数据源配置原样保留；
- 旧平台账号 id（如 `2129019236390014976`）与新账号体系不通用，反馈的 `owner_id` 保留原值作为历史标识，不影响管理员查看；
- 管理员与封禁记录不自动迁移：用 `ADMIN_EMAILS` 指定新管理员，或在后台重新处理。

## 五、部署

**方式一：Docker（推荐，单条命令）**

```bash
cp .env.example .env   # 按需修改 ADMIN_EMAILS 等
./deploy.sh            # 等价于 docker compose up -d --build
```

**方式二：直接用 Node（需 Node 22.5+）**

```bash
./scripts/start.sh
```

两种方式都用 `./data` 持久化 SQLite 与运行期数据。

## 六、验证清单

```bash
curl -s localhost:3000/api/health                 # {"ok":true}
curl -s -X POST localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"owner@example.com","password":"OwnerPass123"}'   # 首个用户 admin:true
curl -s -b cookies.txt localhost:3000/api/db/feedbacks?select=*  # 本人/管理员的反馈
```

页面侧：未登录强制登录 → 注册或登录 → 反馈提交与查看 → 后台三块（反馈/用户/数据源）→ 未登录访问接口返回 401，封禁用户返回 403。

## 七、注意事项

- `node:sqlite` 在 Node 22 仍标记为实验特性，启动带 `--experimental-sqlite`（脚本已内置）；
- 备份：定期复制 `data/app.db` 即可（WAL 模式下同时存在 `-wal`/`-shm` 文件，建议停机备份或使用 `sqlite3 .backup`）；
- 内容审核规则仍在 `moderation.json`，`political` 类目由运营方按当地法规补充；
- 反向代理部署时需透传 `X-Forwarded-For`，否则限流按代理 IP 统计。
