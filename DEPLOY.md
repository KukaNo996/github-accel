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
| `BACKUP_TOKEN` | 空 | 设置后 `/api/admin/export` 需带 `?token=` |
| `PROXY_TOKEN` 等 | 空 | 统一代理鉴权与限流，见 `docs/PROXY-ROUTER.md` |

## 自检

```bash
npm test                # 62 条单元测试
curl http://127.0.0.1:12339/api/state   # 应返回 hosts 数组
curl http://127.0.0.1:12339/api/admin/export  # 全量快照，用于重建
```
