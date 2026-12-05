'use strict';

/**
 * 线上数据备份：拉取站点当前的镜像状态与上报记录，落成本地快照。
 *
 * 用法：
 *   node scripts/backup.js                # 备份线上站点
 *   node scripts/backup.js --base=URL     # 指定站点
 *   node scripts/backup.js --archive      # 备份后归档到 GitHub（backups/latest.json）
 *
 * 输出：data/backups/github-accel-YYYYMMDD-HHmmss.json（保留最近 14 份）
 *
 * 恢复方式：把备份中的 state.hosts 与 reports 写回 seed/state.json、
 * seed/reports.json，再发布一次，运行期目录会按种子重新初始化。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'backups');
const ARCHIVE_DIR = path.join(ROOT, 'backups');
const KEEP = 14;

const argBase = process.argv.find((a) => a.startsWith('--base='));
const BASE = (argBase ? argBase.slice(7) : 'https://github-accel.app.workbuddy.host').replace(/\/+$/, '');
const SHARECODE = process.env.SHARECODE || 'GJ7PPK7UAM';
const ARCHIVE = process.argv.includes('--archive');
const FORCE = process.argv.includes('--force'); // 与 --archive 同用：内容未变也重新归档

function withShare(p) {
  return `${BASE}${p}${p.includes('?') ? '&' : '?'}sharecode=${encodeURIComponent(SHARECODE)}`;
}

async function getJsonOnce(p, timeoutMs) {
  const res = await fetch(withShare(p), { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${p} -> HTTP ${res.status} ${text.slice(0, 120)}`);
    err.status = res.status;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${p} -> 非 JSON 响应：${text.slice(0, 120)}`);
  }
}

/**
 * 拉取 JSON，带重试：网络抖动、超时、5xx 各重试两次（退避 1.5s / 4s）。
 * 4xx 属于确定性结果（如接口未发布返回 404），不重试，避免无谓等待。
 */
async function getJson(p, timeoutMs = 60000, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await getJsonOnce(p, timeoutMs);
    } catch (e) {
      lastErr = e;
      const deterministic = e.status >= 400 && e.status < 500;
      if (deterministic || i === attempts - 1) break;
      const wait = i === 0 ? 1500 : 4000;
      console.log(`  拉取失败（${e.message}），${wait / 1000}s 后重试（第 ${i + 2}/${attempts} 次）`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function prune() {
  const files = fs
    .readdirSync(OUT_DIR)
    .filter((f) => /^github-accel-.*\.json$/.test(f))
    .sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP))) {
    fs.unlinkSync(path.join(OUT_DIR, f));
  }
  return files.slice(Math.max(0, files.length - KEEP));
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  let bundle;
  try {
    // 优先全量导出接口：包含完整上报记录与内部状态字段
    const full = await getJson('/api/admin/export', 90000);
    if (full && full.ok && full.state) {
      bundle = {
        kind: 'github-accel-backup',
        version: 2,
        exportedAt: full.exportedAt || new Date().toISOString(),
        source: BASE,
        state: full.state,
        reports: Array.isArray(full.reports) ? full.reports : [],
        reportStats: null,
        reportsTruncated: false,
      };
    }
  } catch (e) {
    console.warn(`全量导出不可用（${e.message}），回退到公开接口`);
  }

  if (!bundle) {
    const [state, reports] = await Promise.all([getJson('/api/state'), getJson('/api/reports')]);
    bundle = {
      kind: 'github-accel-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      source: BASE,
      state: {
        hosts: state.hosts || [],
        logs: state.logs || [],
        events: state.events || [],
        trend: state.trend || [],
        updatedAt: state.updatedAt || null,
        startedAt: state.startedAt || null,
        round: state.round || 0,
      },
      reports: reports.items || [],
      reportStats: reports.stats || null,
      reportsTruncated: Boolean(reports.stats && reports.stats.total > (reports.items || []).length),
    };
  }

  const file = path.join(OUT_DIR, `github-accel-${stamp()}.json`);
  fs.writeFileSync(file, JSON.stringify(bundle, null, 2));
  const kept = prune();

  console.log(`备份完成：${file}`);
  console.log(
    `  主机 ${bundle.state.hosts.length} 个 · 上报记录 ${bundle.reports.length} 条${
      bundle.reportsTruncated ? '（接口最多 50 条，已截断）' : ''
    }`
  );
  console.log(`  保留份数：${kept.length}/${KEEP}`);
  console.log(`  重建方式：node scripts/restore.js ${path.relative(ROOT, file)} --apply 后发布`);

  if (ARCHIVE) archive(bundle);
})();

/** 归档到 GitHub：内容无变化时跳过，避免每天产生空提交 */
function archive(bundle) {
  const target = path.join(ARCHIVE_DIR, 'latest.json');
  const slim = { hosts: bundle.state.hosts, reports: bundle.reports };

  let prev = null;
  try {
    const old = JSON.parse(fs.readFileSync(target, 'utf8'));
    prev = JSON.stringify({ hosts: old.state.hosts, reports: old.reports });
  } catch {
    prev = null;
  }

  if (!FORCE && prev === JSON.stringify(slim)) {
    console.log('\n归档：内容与 backups/latest.json 一致，跳过提交');
    return;
  }

  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  fs.writeFileSync(target, JSON.stringify(bundle, null, 2));

  try {
    gitRun(['add', 'backups/latest.json']);
    const msg = `备份 ${new Date().toISOString().slice(0, 10)}（${bundle.state.hosts.length} 主机 / ${bundle.reports.length} 条记录）`;
    gitRun(['commit', '-m', msg]);
  } catch (e) {
    console.warn('\n归档：提交失败，文件已就地更新');
    console.warn(String(e.stderr || e.message).trim().slice(0, 300));
    return;
  }

  const pushed = pushWithRetry();
  if (pushed.ok) {
    console.log(`\n归档：已推送（${pushed.via}）`);
    if (pushed.attempts > 1) console.log(`  前 ${pushed.attempts - 1} 次失败，已自动切换策略`);
  } else {
    console.warn('\n归档：推送失败，提交已在本地，稍后可手动重试');
    console.warn('  可执行：git -c http.proxy= -c https.proxy= push origin main');
    console.warn(String(pushed.error || '').trim().slice(0, 300));
  }
}

/** 统一的 git 调用：限制超时，避免网络异常时长时间挂起 */
function gitRun(args, extra = {}) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 90_000,
    ...extra,
  });
}

/** 同步等待，避免用 async 打断脚本的直线流程 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 推送失败自动重试：
 *   1. 常规推送
 *   2. 强制 HTTP/1.1（部分代理对 HTTP/2 隧道不友好）
 *   3. 绕过本地代理直连（代理返回 502/握手失败时最有效）
 * 每次失败后短暂退避，全部失败才返回错误。
 */
function pushWithRetry() {
  const directEnv = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete directEnv[k];

  const plans = [
    { via: '常规', args: ['push', 'origin', 'main'] },
    { via: 'HTTP/1.1', args: ['-c', 'http.version=HTTP/1.1', 'push', 'origin', 'main'] },
    { via: '直连', args: ['-c', 'http.proxy=', '-c', 'https.proxy=', 'push', 'origin', 'main'], env: directEnv },
  ];

  let lastError = '';
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    try {
      gitRun(plan.args, plan.env ? { env: plan.env } : {});
      return { ok: true, via: plan.via, attempts: i + 1 };
    } catch (e) {
      lastError = String(e.stderr || e.message);
      if (i < plans.length - 1) {
        console.log(`  推送失败（${plan.via}），${1.5 * (i + 1)}s 后改用「${plans[i + 1].via}」重试`);
        sleepSync(1500 * (i + 1));
      }
    }
  }
  return { ok: false, attempts: plans.length, error: lastError };
}
