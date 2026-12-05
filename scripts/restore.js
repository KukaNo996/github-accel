'use strict';

/**
 * 从备份文件重建站点种子数据（配合发布即可一键重建）。
 *
 * 用法：
 *   node scripts/restore.js data/backups/github-accel-20261204-094920.json [--apply]
 *
 * 默认只做校验与差异预览；加 --apply 才写入 seed/state.json、seed/reports.json。
 * 写入后重新发布站点，运行期目录会按新种子初始化，站点即恢复到备份时的状态。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 允许通过 SEED_DIR 指向其他目录（测试或迁移时避免改动仓库内种子）
const SEED_DIR = process.env.SEED_DIR ? path.resolve(process.env.SEED_DIR) : path.join(ROOT, 'seed');

const file = process.argv[2];
const apply = process.argv.includes('--apply');

if (!file) {
  console.error('用法: node scripts/restore.js <备份文件> [--apply]');
  process.exit(1);
}

const bundle = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));

function fail(msg) {
  console.error(`校验失败：${msg}`);
  process.exit(1);
}

if (bundle.kind !== 'github-accel-backup') fail('不是本站备份文件（kind 不匹配）');
const hosts = bundle.state && bundle.state.hosts;
if (!Array.isArray(hosts) || !hosts.length) fail('备份中缺少 state.hosts');
const reports = Array.isArray(bundle.reports) ? bundle.reports : [];

const byStatus = {};
for (const h of hosts) byStatus[h.status] = (byStatus[h.status] || 0) + 1;

console.log('备份信息');
console.log(`  导出时间：${bundle.exportedAt || '未知'}`);
console.log(`  来源：${bundle.source || '未知'}`);
console.log(`  主机：${hosts.length} 个 ${JSON.stringify(byStatus)}`);
console.log(`  上报记录：${reports.length} 条`);

const stateFile = path.join(SEED_DIR, 'state.json');
const reportsFile = path.join(SEED_DIR, 'reports.json');

function currentCount(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(j) ? j.length : (j.hosts || []).length;
  } catch {
    return null; // 文件不存在或不可解析
  }
}

const fmtCount = (file, unit) => {
  const n = currentCount(file);
  return n === null ? '未创建' : `${n} ${unit}`;
};

console.log('\n当前种子');
console.log(`  seed/state.json：${fmtCount(stateFile, '个主机')}`);
console.log(`  seed/reports.json：${fmtCount(reportsFile, '条记录')}`);

if (!apply) {
  console.log('\n以上为预览。确认无误后加 --apply 写入种子，再发布站点完成重建。');
  process.exit(0);
}

fs.mkdirSync(SEED_DIR, { recursive: true });
fs.writeFileSync(stateFile, JSON.stringify(bundle.state));
fs.writeFileSync(reportsFile, JSON.stringify(reports));
console.log(`\n已写入：${stateFile}`);
console.log(`已写入：${reportsFile}`);
console.log('下一步：提交并发布站点，运行期目录将按新种子重建。');
