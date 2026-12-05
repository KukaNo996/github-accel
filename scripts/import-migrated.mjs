// 把迁移快照导入本地 SQLite，并做一致性校验。
// 用法：node scripts/import-migrated.mjs [快照目录]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = require('../lib/standalone/db.js');

const dir = process.argv[2] || pickLatest();
function pickLatest() {
  const base = path.join('backups');
  const list = fs
    .readdirSync(base)
    .filter((n) => n.startsWith('cloud-export'))
    .sort();
  if (!list.length) {
    console.error('未找到备份目录，请先执行 scripts/export-cloud.mjs');
    process.exit(1);
  }
  return path.join(base, list[list.length - 1]);
}

function readJson(name) {
  const f = path.join(dir, name);
  if (!fs.existsSync(f)) return [];
  try {
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const report = { dir, imported: {}, skipped: {}, warnings: [] };

// 1) 反馈：原样保留内容与状态；旧账号 id 保留为 legacy 标识
const feedbacks = readJson('feedbacks.json');
let fbN = 0;
for (const r of feedbacks) {
  try {
    store.insertRow('feedbacks', {
      id: Number(r.id) || undefined,
      owner_id: String(r.owner_id || 'legacy'),
      content: String(r.content || ''),
      category: String(r.category || 'other'),
      contact: r.contact || null,
      status: String(r.status || 'pending'),
      created_at: r.created_at || new Date().toISOString(),
      updated_at: r.updated_at || r.created_at || new Date().toISOString(),
    });
    fbN += 1;
  } catch (e) {
    report.warnings.push(`反馈 ${r.id} 导入失败：${e.message}`);
  }
}
report.imported.feedbacks = fbN;

// 2) 回复
const replies = readJson('feedback_replies.json');
let rpN = 0;
for (const r of replies) {
  try {
    store.insertRow('feedback_replies', {
      feedback_id: Number(r.feedback_id),
      owner_id: String(r.owner_id || 'legacy'),
      content: String(r.content || ''),
      status: r.status || null,
      created_at: r.created_at || new Date().toISOString(),
    });
    rpN += 1;
  } catch (e) {
    report.warnings.push(`回复 ${r.id} 导入失败：${e.message}`);
  }
}
report.imported.feedback_replies = rpN;

// 3) 数据源配置
const sources = readJson('data_sources.json');
let dsN = 0;
for (const r of sources) {
  try {
    store.upsertRows(
      'data_sources',
      [
        {
          id: String(r.id),
          label: String(r.label || r.id),
          url: r.url || null,
          kind: r.kind || 'page',
          enabled: r.enabled === false || r.enabled === 0 ? 0 : 1,
          sort: Number(r.sort) || 100,
          updated_at: r.updated_at || new Date().toISOString(),
        },
      ],
      'id',
    );
    dsN += 1;
  } catch (e) {
    report.warnings.push(`数据源 ${r.id} 导入失败：${e.message}`);
  }
}
report.imported.data_sources = dsN;

// 4) 管理员与封禁：旧平台账号 id 与本地账号体系不同，不能直接迁移
const admins = readJson('admins.json');
const status = readJson('user_status.json');
if (admins.length) {
  report.skipped.admins = admins.length;
  report.warnings.push(
    `有 ${admins.length} 个旧平台管理员（如 ${admins[0].email || admins[0].uid}）未迁移：本地账号体系与平台账号 id 不通用，请在本地注册后用 ADMIN_EMAILS 指定管理员。`,
  );
}
if (status.length) {
  report.skipped.user_status = status.length;
  report.warnings.push(`有 ${status.length} 条旧封禁记录未迁移：其用户 id 在本地不存在，需在后台按新账号重新处理。`);
}

// 5) 一致性校验：对比快照与库内行数
const counts = {
  feedbacks: store.selectRows('feedbacks', { limit: 100000 }).length,
  feedback_replies: store.selectRows('feedback_replies', { limit: 100000 }).length,
  data_sources: store.selectRows('data_sources', { limit: 100000 }).length,
};
report.verify = {
  expected: { feedbacks: feedbacks.length, feedback_replies: replies.length, data_sources: sources.length },
  actual: counts,
  consistent:
    counts.feedbacks >= feedbacks.length &&
    counts.feedback_replies >= replies.length &&
    counts.data_sources >= sources.length,
};

console.log(JSON.stringify(report, null, 2));
if (!report.verify.consistent) process.exitCode = 2;
