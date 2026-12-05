# 运行期数据备份

`latest.json` 是站点最近一次备份（镜像状态 + 上报记录），用于沙箱重建。

- 生成：`node scripts/backup.js`（写入 data/backups，保留 14 份）
- 归档：取最新一份覆盖此文件并提交，历史版本见本目录提交记录
- 恢复：`node scripts/restore.js backups/latest.json --apply` 后重新发布
- 说明：不含访客 IP 原文，仅保留域名清单与上报结果
