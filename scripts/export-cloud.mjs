// 从 WorkBuddy 云数据库导出全部业务数据，供迁移到独立部署使用。
// 用法：node scripts/export-cloud.mjs [输出目录]
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

const ENDPOINT = (process.env.CLOUD_ENDPOINT || 'https://accelerate-navigation.app.workbuddy.host').replace(/\/+$/, '');
const KEY = process.env.CLOUD_PUBLISHABLE_KEY || 'wbpk_9aqT1octdDatvZbLrNS8Ng_h0ZFEN3aTmtYmOibkbXTgc9ua5lNAFDU';

const TABLES = [
  { name: 'feedbacks', query: 'select=*&order=id.asc' },
  { name: 'feedback_replies', query: 'select=*&order=id.asc' },
  { name: 'admins', query: 'select=*' },
  { name: 'user_status', query: 'select=*' },
  { name: 'data_sources', query: 'select=*&order=sort.asc' },
  { name: 'proxy_tickets', query: 'select=*' },
];

function getJson(url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'x-wb-webapp-access-key': KEY,
          Accept: 'application/json',
          'User-Agent': 'accel-migrator/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ ok: false, status: res.statusCode, error: body.slice(0, 200) });
          try {
            resolve({ ok: true, rows: JSON.parse(body) });
          } catch {
            resolve({ ok: false, status: res.statusCode, error: 'bad-json' });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end();
  });
}

const outDir = process.argv[2] || path.join('backups', 'cloud-export-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, ''));
fs.mkdirSync(outDir, { recursive: true });

const summary = { exportedAt: new Date().toISOString(), endpoint: ENDPOINT, tables: {} };
let failed = 0;

for (const t of TABLES) {
  const res = await getJson(`${ENDPOINT}/.cloud/database/rest/v1/${t.name}?${t.query}`);
  if (res.ok) {
    fs.writeFileSync(path.join(outDir, t.name + '.json'), JSON.stringify(res.rows, null, 2));
    summary.tables[t.name] = { ok: true, rows: res.rows.length };
    console.log(`[export] ${t.name}: ${res.rows.length} 行`);
  } else {
    summary.tables[t.name] = { ok: false, error: res.error || `HTTP ${res.status}` };
    failed += 1;
    console.warn(`[export] ${t.name} 失败: ${res.error || res.status}`);
  }
}

fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(summary, null, 2));
console.log(`[export] 输出目录: ${outDir}`);
if (failed) {
  console.warn(`[export] 有 ${failed} 张表导出失败，请检查网络或凭证`);
  process.exitCode = 1;
}
