# 部署与迁移

本站是单端口 Node 服务，无外部依赖（无数据库、无构建步骤），换环境后按下列任一种方式即可跑起来。

## 方式一：直接用仓库内数据启动（最快）

```bash
git clone <repo>
cd github-accel
node server.js          # 或 npm start
```

启动后监听 `PORT`（默认 12339），访问 `http://localhost:12339/`。

此时使用 `seed/` 的基线数据（97 个镜像、18 条上报记录）。

## 方式二：导入最新备份后再启动（与线上一致）

```bash
git clone <repo>
cd github-accel
npm run restore         # 把 backups/latest.json 写入 seed/
npm start
```

`npm run restore` 等价于 `node scripts/restore.js backups/latest.json --apply`，会把备份中的
主机状态与上报记录写回 `seed/state.json`、`seed/reports.json`；再做一次恢复预览可去掉 `--apply`。

`npm run rebuild` 是二者的合并动作：恢复种子后直接启动。

## 运行期数据放在哪

| 位置 | 用途 |
| --- | --- |
| `seed/` | 随仓库提交的初始数据，首次启动或沙箱重建时导入 |
| `data/` | 本地调试与脚本工作区（已在 `.gitignore` 中，不参与部署） |
| 系统临时目录 `github-accel-data/` | 真正的运行期数据（默认），发布新版本不会覆盖 |
| `backups/` | 备份归档，`latest.json` 为最近一次线上快照 |

运行期目录可用 `DATA_DIR` 覆盖，例如本地想直接用仓库数据：`DATA_DIR=./data node server.js`。

## 数据备份与恢复

```bash
npm run backup            # 拉取线上快照 → data/backups/github-accel-<时间>.json（保留 14 份）
npm run backup:archive    # 备份后直接归档到 GitHub 的 backups/latest.json（内容无变化则跳过提交）
npm run restore           # 把 backups/latest.json 写入 seed/，随后重新部署即恢复
```

数据外送只走 GitHub（私有仓库），不依赖其他网盘通道。`backup:archive` 会在内容变化时自动
`git add backups/latest.json && git commit && git push origin main`，提交信息含主机数与记录数。

推送遇到代理 502 或 TLS 握手失败时脚本会自动降级重试：常规推送 → HTTP/1.1 → 绕过本地代理直连，
每级退避后重试，全部失败才提示手动命令。需要强制重新归档（内容未变）时用
`node scripts/backup.js --archive --force`。

完整链路：`备份 → 换环境 clone → npm run restore → npm start`。

## 发布到线上

部署到自有服务器：解压到目标目录，按上文配置环境变量后启动即可；更新时替换代码、保留 `DATA_DIR` 不变。
发布不会覆盖运行期数据（数据在系统临时目录），因此累积的节点状态与上报记录不会回滚。

## 可选环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 12339 | 监听端口 |
| `DATA_DIR` | 系统临时目录 | 运行期数据目录 |
| `BACKUP_TOKEN` | 空 | 设置后 `/api/admin/export` 需带 `?token=`；同时用作备份推送的 Bearer 凭据 |
| `BACKUP_DIR` | `./backups/daily` | 每日备份落盘目录，**应指向持久卷** |
| `BACKUP_KEEP` | 3 | 全量备份保留份数（每小时一份即 3 小时历史），超出按时间删除最旧的 |
| `BACKUP_SLIM` | 1 | 是否产出精简快照；置 0 关闭 |
| `BACKUP_SLIM_KEEP` | 3 | 小时级精简快照保留份数 |
| `BACKUP_SLIM_DAILY_KEEP` | 30 | 天级精简快照保留份数（每天一份，覆盖同一日期文件） |
| `BACKUP_INTERVAL_MS` | 3600000 | 备份与同步间隔，默认 1 小时 |
| `BACKUP_CHECK_MS` | 600000 | 检查间隔；进程内定时器不可靠，健康检查也会触发补跑 |
| `BACKUP_WEBHOOK` | 空 | 配置后把每次备份推到该地址（首份发全量，之后只发变化） |
| `BACKUP_GIT_REMOTE` | Gitee github-go 仓库 | 备份同步的 Git 远端，默认 `https://gitee.com/KukaNo996/github-go.git` |
| `BACKUP_GIT_TOKEN` | 空 | Gitee 私人令牌；**不配则无法推送** |
| `BACKUP_GIT_BRANCH` | master | 同步分支（Gitee 默认 master） |
| `BACKUP_GIT_DIR` | `~/.github-accel-backup-git` | 同步用的本地工作副本 |
| `TRENDING_CHECK_MS` | 600000 | 热榜每日调度检查间隔；启动补跑与周期检查均按东八区自然日去重 |
| `PROXY_TOKEN` 等 | 空 | 统一代理鉴权与限流，见 `docs/PROXY-ROUTER.md` |
| `PROXY_DEVICE_RATE_LIMIT` / `PROXY_DEVICE_BLOCK_MS` 等 | 30 / 300000 | 下载/加速入口按设备指纹每分钟限流、违规封禁与自动解封，详见 `docs/PROXY-ROUTER.md` |

### 每小时同步到 Gitee

备份除了本地留存，还会同步到 Git 远端，用于整机重装后取回数据。
远端仓库只保留 `latest.json`（恢复入口）与 `index.json`（备份索引），
每小时覆盖式提交一次，仓库体积恒等于当前数据大小，不会按小时膨胀。

防覆盖：推送前比对远端 `latest.json` 的时间戳，**远端不早于本次数据就跳过**，
旧数据永远盖不掉新数据；历史版本留在本地 `BACKUP_DIR`。

### 备份调度

进程内自带调度：启动后补跑一次，之后每 10 分钟检查是否满 1 小时；托管沙箱零访问会回收进程，
所以 `GET /api/health` 也会作为唤醒信号触发补跑，备份状态直接从该接口的 `backup` 字段读取。

已有 cron / 任务计划时也可以外部驱动（二者等价，`--if-due` 天然防重复）：

```bash
node scripts/backup-daily.js            # 立即备份一次
node scripts/backup-daily.js --if-due   # 距上次不足 24 小时则跳过
node scripts/backup-daily.js --info     # 只查看状态
```

单份全量快照含节点全量状态、上报记录与各数据文件原文（可逐字节还原）；
`index.json` 里每份都带相对上一份的 `added / removed / changed` 节点清单与新增上报条数。

### 热榜调度

热榜（`week` 本周增长 / `zh` 中文热榜 / `all` 高星总榜）每天**北京时间 07:00** 自动刷新一次：

- 三份榜单按 `week → zh → all` 顺序抓取，同一时刻只允许一个刷新任务，避免并发触发 GitHub 限流；
- 页面与 `GET /api/trending` 只读缓存，**不支持手动刷新**（`refresh=1` 已移除），任何 HTTP 请求都不会触发 GitHub API 调用；
- 托管沙箱在 07:00 未运行（零访问被回收）时，启动后或下一次周期检查会补跑当天这一轮；
- 最近一次成功调度的东八区自然日持久化在 `DATA_DIR/trending-schedule.json`，同一天内多次重启或定时器抖动不会重复抓取；
- 单份榜单失败回退旧缓存并标记 `stale`，不影响其他榜单与进程；整轮全部失败时 30 分钟后重试，当天最多 3 次；
- 强烈建议在 `.env` 或部署面板环境变量中配置 `GITHUB_TOKEN`（或 `GH_TOKEN`，只读令牌即可），否则 GitHub 搜索接口按出口 IP 匿名限流 60 次/小时，共享 IP 极易触发 403；修改后需重启进程生效。直连失败时会自动尝试多个健康镜像作为兜底（不支持 `api.github.com` 的镜像会被跳过并短期记住，令牌不会发给镜像）。

### 精简快照（长期兜底）

全量快照约 1.2MB，其中大部分是可重算的榜单与简介缓存；真正不可再生的是
节点清单、上报记录、状态判定、监控统计与网络检测统计，这部分单独存一份精简快照，
约 100KB（全量的 1/12）：

| 段 | 内容 |
| --- | --- |
| `nodes` | 节点清单：host / name / baseUrl / kind / source |
| `status` | 状态清单：可用性判定、速度、延迟、检测次数、剔除原因 |
| `reports` | 上报清单：提交记录与审核结果 |
| `monitor` | 监控清单：请求趋势、组件统计、事件与最近检测日志（截断） |
| `netcheck` | 检测清单：访客网络检测统计 |

落盘位置：`BACKUP_DIR/slim/`（小时级，保留 3 份）与 `BACKUP_DIR/slim-daily/`
（天级，每天覆盖同一日期文件，保留 30 天）。约 3MB 覆盖「3 小时精细 + 30 天兜底」。

恢复优先级：全量备份 → Git 远端 → **精简快照** → 仓库快照 → seed 基线。

## 自检

```bash
npm test                # 86 条单元测试
curl http://127.0.0.1:12339/api/state   # 应返回 hosts 数组
curl http://127.0.0.1:12339/api/admin/export  # 全量快照，用于重建
curl http://127.0.0.1:12339/api/health | grep backup  # 备份状态
```
