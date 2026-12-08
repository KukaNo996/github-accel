'use strict';

/**
 * 手动/外部调度触发一次全量备份。
 *
 * 用法：
 *   node scripts/backup-daily.js            # 立即备份一次（到点与否都执行）
 *   node scripts/backup-daily.js --if-due   # 距上次不足 24 小时则跳过（给 cron 用）
 *   node scripts/backup-daily.js --info     # 只看当前备份状态，不写盘
 *
 * 与进程内定时器等价，适合服务器已有 cron / Windows 任务计划的场景：
 *   0 4 * * *  cd /app && node scripts/backup-daily.js --if-due >> logs/backup.log 2>&1
 */

process.env.BACKUP_CLI = '1';

// 与 server.js 一致：先读 .env，再把时区固定到东八区。
// 否则命令行备份出的文件名是 UTC 时刻，和站点产出的混在一起难以对照。
require('../lib/envfile').load();
if (!process.env.TZ) process.env.TZ = 'Asia/Shanghai';

const backupjob = require('../lib/backupjob');

(async () => {
  if (process.argv.includes('--info')) {
    console.log(JSON.stringify(backupjob.info(), null, 2));
    return;
  }

  const r = process.argv.includes('--if-due') ? await backupjob.tick('cli') : await backupjob.run('cli');

  if (r && r.skipped) {
    console.log(`未到备份时间，跳过。下次可执行时间约 ${Math.round((r.nextInMs || 0) / 3600000)} 小时后。`);
    return;
  }
  if (!r || !r.ok) {
    console.error('备份失败：' + ((r && r.error) || '未知错误'));
    process.exitCode = 1;
    return;
  }

  console.log(`备份完成：${r.file}`);
  console.log(`  目录：${r.dir}`);
  console.log(`  大小：${(r.bytes / 1024).toFixed(1)} KB`);
  console.log(`  保留：${r.entries} 份`);
  if (r.delta) {
    console.log(
      `  变化：新增 ${r.delta.hosts.added.length} / 移除 ${r.delta.hosts.removed.length} / 变更 ${r.delta.hosts.changed.length} / 新增上报 ${r.delta.reports.added}`
    );
  } else {
    console.log('  变化：首份备份（基线）');
  }
  if (r.push && r.push.ok === false) console.warn('  远端推送失败：' + (r.push.error || r.push.status));
  else if (r.push && r.push.skipped) console.log('  远端推送：未配置 BACKUP_WEBHOOK，仅本地留存');
})();
