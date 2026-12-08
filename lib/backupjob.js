'use strict';

/**
 * 每日全量备份 + 增量变更记录
 *
 * 设计取舍：
 *  1. 备份内容以「数据目录里的 JSON 文件」为准，而不是挑几个字段。
 *     新增数据文件（如将来的新榜单缓存）会自动被纳入，不需要改这里。
 *  2. 全量每天一份，另在索引里记录「相对上一份的差异」（新增/移除/变更的节点、
 *     新增的上报记录）。这样既能整包恢复，也能只把变化推给远端做增量同步。
 *  3. 定时器在托管沙箱里不可靠（零访问时进程被回收），因此除了 setInterval，
 *     每次健康检查也会触发一次兜底检查：错过的时间点由下一次访问补偿。
 *  4. 远端推送只走 HTTP（BACKUP_WEBHOOK），不内置 SSH/rsync：
 *     凭据由调用方以 URL + Token 表达，避免把私钥塞进容器。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DATA_DIR } = require('./datadir');
const engine = require('./engine');
const reports = require('./reports');
const backupGit = require('./backupgit');

const ROOT = path.join(__dirname, '..');

/** 备份落盘目录：默认项目内 backups/daily（部署时应指向持久卷） */
const DIR = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(ROOT, 'backups', 'daily');
const KEEP = Math.max(1, Number(process.env.BACKUP_KEEP || 3));
const INTERVAL_MS = Math.max(10 * 60 * 1000, Number(process.env.BACKUP_INTERVAL_MS || 60 * 60 * 1000));
const CHECK_MS = Math.max(60 * 1000, Number(process.env.BACKUP_CHECK_MS || 10 * 60 * 1000));
const WEBHOOK = process.env.BACKUP_WEBHOOK || '';
const TOKEN = process.env.BACKUP_TOKEN || '';

const STATE_FILE = path.join(DIR, '.state.json');
const INDEX_FILE = path.join(DIR, 'index.json');

/**
 * 精简快照：只保留不可再生的清单类数据，体积约为全量的 1/15。
 *
 * 全量 1.2MB 里绝大部分是榜单缓存、仓库简介缓存这类可重算数据，
 * 真正丢了就回不来的是「节点清单 / 上报记录 / 状态判定 / 监控与检测统计」。
 * 小时级留全量（回滚用），精简快照按天留 30 份（长期兜底用）。
 */
const SLIM_ENABLED = String(process.env.BACKUP_SLIM || '1') !== '0';
const SLIM_DIR = path.join(DIR, 'slim');
const SLIM_DAILY_DIR = path.join(DIR, 'slim-daily');
const SLIM_KEEP = Math.max(1, Number(process.env.BACKUP_SLIM_KEEP || 3));
const SLIM_DAILY_KEEP = Math.max(1, Number(process.env.BACKUP_SLIM_DAILY_KEEP || 30));
// 监控日志类数据截断上限：全量状态文件里 logs 有 600 条，精简快照只留最近的一段
const SLIM_LIMIT = { logs: 100, events: 60, crawlLog: 20 };

/**
 * 纳入备份的数据文件。
 *
 * 固定清单保证顺序稳定；同时扫一遍数据目录里的其他 .json，
 * 把新增的数据文件（以后加的任何缓存/清单）自动纳入，
 * 不必每加一个文件就回来改这里。临时文件与合并备份排除在外。
 */
function listDataFiles() {
  const out = new Set(DATA_FILES);
  try {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      if (/\.before-merge-\d+\.json$/.test(name)) continue;
      out.add(name);
    }
  } catch {
    /* 目录还不存在时用固定清单 */
  }
  return [...out];
}
const DATA_FILES = [
  'state.json',
  'reports.json',
  'subscriptions.json',
  'trending-week.json',
  'trending-all.json',
  'trending-zh.json',
  'star-snapshots.json',
  'zh-star-snapshots.json',
  'repo-intro.json',
  'import.json',
  // 历次批量导入的节点清单与实际收录结果，重装后可据此重建
  'imported-nodes.json',
];

let timer = null;
let running = null;
const state = { lastAt: 0, lastOk: false, lastError: '', lastGitError: '', lastFile: '', lastDelta: null, count: 0, lastGitAt: 0, lastSlimAt: 0, lastSlimBytes: 0 };

/* ------------------------- 工具 ------------------------- */

const pad = (n) => String(n).padStart(2, '0');

/**
 * 文件名时间戳精确到毫秒。
 * 只精确到秒会出事：连续收录多个节点时，每次收录都触发一次备份，
 * 同一秒内连发几次就会生成同名文件——后一份覆盖前一份，
 * 索引里却留下多条指向同一文件的记录（实测出现过 5 条撞成 1 个文件）。
 */
function stamp(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, '0')}`
  );
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readRaw(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/* ------------------------- 采集 ------------------------- */

/** 单个节点用于判重的指纹：只取会影响展示与选路的字段 */
function hostFingerprint(h) {
  const raw = [
    h.status,
    h.kind,
    h.speedBps || 0,
    h.latencyMs || 0,
    h.checks || 0,
    h.okChecks || 0,
    h.webOk ? 1 : 0,
    h.removedReason || '',
  ].join('|');
  return sha256(raw).slice(0, 16);
}

/**
 * 取节点列表：优先用引擎内存态（服务运行中就是最新值）；
 * 命令行/cron 场景下引擎未启动，退回去读运行期状态文件，
 * 否则会备出一份 0 节点的空包。
 */
function hostList() {
  const live = engine.state && engine.state.hosts;
  if (Array.isArray(live) && live.length) return live;
  const j = readJson(path.join(DATA_DIR, 'state.json'), null);
  return (j && Array.isArray(j.hosts) ? j.hosts : []);
}

/**
 * 打包全量数据：节点状态（引擎快照，含运行期统计）+ 上报记录 + 各数据文件原文。
 * 数据文件用原文而不是解析后的对象，是为了恢复时能逐字节还原，避免二次序列化失真。
 */
function collect() {
  const hostsRaw = hostList();
  const stateFile = readJson(path.join(DATA_DIR, 'state.json'), {}) || {};
  const snap = engine.state && engine.state.hosts && engine.state.hosts.length ? engine.snapshot() : null;

  const hosts = hostsRaw.map((h) => ({
    host: h.host,
    name: h.name,
    baseUrl: h.baseUrl,
    kind: h.kind,
    status: h.status,
    speedBps: h.speedBps || 0,
    latencyMs: h.latencyMs || 0,
    checks: h.checks || 0,
    okChecks: h.okChecks || 0,
    webOk: Boolean(h.webOk),
    source: h.source || '',
    lastCheckedAt: h.lastCheckedAt || null,
    removedAt: h.removedAt || null,
    removedReason: h.removedReason || '',
    fp: hostFingerprint(h),
  }));

  const files = {};
  for (const name of listDataFiles()) {
    const p = path.join(DATA_DIR, name);
    const raw = readRaw(p);
    if (raw == null) continue;
    files[name] = { bytes: Buffer.byteLength(raw), sha256: sha256(raw), raw };
  }

  return {
    kind: 'github-accel-full',
    schemaVersion: 1,
    at: new Date().toISOString(),
    site: {
      round: (snap && snap.round) || stateFile.round || 0,
      updatedAt: (snap && snap.updatedAt) || stateFile.updatedAt || null,
      startedAt: (snap && snap.startedAt) || stateFile.startedAt || null,
      hostCount: hosts.length,
    },
    hosts,
    reports: reports.all(),
    files,
  };
}

/* ------------------------- 增量 ------------------------- */

/**
 * 与上一份备份比较，得出可增量同步的最小变化集。
 * reports 只报新增条数（上报记录是追加写入的，无变更/删除语义）。
 */
function diff(prev, cur) {
  if (!prev) {
    return {
      baseline: true,
      hosts: { added: cur.hosts.map((h) => h.host), removed: [], changed: [] },
      reports: { total: cur.reports.length, added: cur.reports.length },
    };
  }

  const before = new Map((prev.hosts || []).map((h) => [h.host, h.fp]));
  const after = new Map(cur.hosts.map((h) => [h.host, h.fp]));

  const added = [];
  const changed = [];
  for (const [host, fp] of after) {
    if (!before.has(host)) added.push(host);
    else if (before.get(host) !== fp) changed.push(host);
  }
  const removed = [...before.keys()].filter((h) => !after.has(h));

  const prevReportKeys = new Set(
    (prev.reports || []).map((r) => `${r.host}|${r.at}`)
  );
  const addedReports = (cur.reports || []).filter((r) => !prevReportKeys.has(`${r.host}|${r.at}`));

  return {
    baseline: false,
    hosts: { added, removed, changed },
    reports: { total: cur.reports.length, added: addedReports.length },
    // 具体新增记录内容一并带上，远端库可以只吃这部分做增量 upsert
    reportsAdded: addedReports.slice(0, 200),
  };
}

/* ------------------------- 落盘与保留 ------------------------- */

function loadIndex() {
  const j = readJson(INDEX_FILE, null);
  return j && Array.isArray(j.entries) ? j : { version: 1, entries: [] };
}

function prune(index) {
  const keep = new Set();
  const drop = [];
  index.entries.sort((a, b) => (a.at < b.at ? 1 : -1));
  index.entries.forEach((e, i) => {
    if (i < KEEP) keep.add(e.file);
    else drop.push(e);
  });
  for (const e of drop) {
    try {
      fs.unlinkSync(path.join(DIR, e.file));
    } catch {
      /* 文件可能已被手工删除 */
    }
  }
  index.entries = index.entries.filter((e) => keep.has(e.file));
  return index;
}

function save(bundle, delta) {
  fs.mkdirSync(DIR, { recursive: true });
  // 毫秒级时间戳仍可能撞车（同一毫秒连发），再兜一个序号保证文件名唯一
  let file = `github-accel-${stamp()}.json`;
  for (let n = 2; fs.existsSync(path.join(DIR, file)); n += 1) {
    file = `github-accel-${stamp()}-${n}.json`;
  }
  const full = path.join(DIR, file);
  const buf = Buffer.from(JSON.stringify(bundle), 'utf8');

  fs.writeFileSync(full, buf);

  const index = loadIndex();
  const entry = {
    at: bundle.at,
    file,
    bytes: buf.length,
    sha256: sha256(buf),
    hosts: {
      total: bundle.hosts.length,
      added: delta.hosts ? delta.hosts.added.length : 0,
      removed: delta.hosts ? delta.hosts.removed.length : 0,
      changed: delta.hosts ? delta.hosts.changed.length : 0,
    },
    reports: delta.reports || { total: 0, added: 0 },
    delta: delta.baseline ? null : { hosts: delta.hosts, reports: delta.reports },
    baseline: Boolean(delta.baseline),
  };
  // 同名文件视为同一次备份：覆盖索引条目而不是追加，避免索引与磁盘对不上
  const dup = index.entries.findIndex((e) => e.file === file);
  if (dup >= 0) index.entries[dup] = entry;
  else index.entries.push(entry);
  prune(index);
  writeJson(INDEX_FILE, index);

  return { file, bytes: buf.length, dir: DIR, entries: index.entries.length, index };
}

/** 远端推送：只发变化（若有 baseline 则发全量），失败不抛 */
async function push(bundle, delta, file) {
  if (!WEBHOOK) return { skipped: true };
  const body = delta.baseline
    ? { mode: 'full', at: bundle.at, bundle }
    : {
        mode: 'delta',
        at: bundle.at,
        site: bundle.site,
        hosts: {
          added: bundle.hosts.filter((h) => delta.hosts.added.includes(h.host)),
          changed: bundle.hosts.filter((h) => delta.hosts.changed.includes(h.host)),
          removed: delta.hosts.removed,
        },
        reports: delta.reportsAdded || [],
        file,
      };

  try {
    const r = await fetch(WEBHOOK, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
        'user-agent': 'github-accel-backup/1.0',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/* ------------------------- 调度 ------------------------- */

async function run(reason = 'schedule') {
  // 连续收录会连着触发多次备份，15 秒内只落一份：既省 IO，也避免同秒撞文件名
  if (reason === 'report' && state.lastAt && Date.now() - state.lastAt < 15000) {
    return { ok: true, skipped: true, reason: 'recent' };
  }
  if (running) return running;
  running = (async () => {
    const t0 = Date.now();
    try {
      const bundle = collect();
      const index = loadIndex();
      const last = index.entries.find((e) => e.file);
      // 用上一份备份的主机摘要做增量参照（读回报文，只取 hosts 指纹）
      let prev = null;
      if (last) {
        const p = path.join(DIR, last.file);
        const j = readJson(p, null);
        if (j && Array.isArray(j.hosts)) prev = { hosts: j.hosts, reports: j.reports || [] };
      }

      const delta = diff(prev, bundle);
      const saved = save(bundle, delta);
      const pushed = await push(bundle, delta, saved.file);
      // 同步到 Git 远端（Gitee）：整机重装时靠它恢复数据
      const gitRes = backupGit.sync(bundle, saved.index);
      const slimRes = saveSlim(bundle);

      state.lastAt = Date.now();
      state.lastOk = true;
      state.lastError = pushed && pushed.ok === false ? `远端推送失败：${pushed.error || pushed.status}` : '';
      // Git 同步失败单独记录：本地备份是成功的，不能让用户误以为没备上
      state.lastGitError = gitRes && gitRes.ok === false ? `Git 同步失败：${gitRes.error || ''}` : '';
      if (gitRes && gitRes.ok && !gitRes.skipped) state.lastGitAt = Date.now();
      if (slimRes && !slimRes.error) {
        state.lastSlimAt = Date.now();
        state.lastSlimBytes = slimRes.bytes;
      }
      state.lastFile = saved.file;
      state.lastDelta = delta.baseline ? null : { hosts: delta.hosts, reports: delta.reports };
      state.count = saved.entries;
      writeJson(STATE_FILE, { ...state, reason, lastPush: pushed, lastGit: gitRes, lastSlim: slimRes, costMs: Date.now() - t0 });
      console.log(
        `[backup] 完成 ${saved.file}：${bundle.hosts.length} 节点 / ${saved.bytes} 字节 / ` +
          `新增 ${state.lastDelta ? state.lastDelta.hosts.added.length : bundle.hosts.length} / 耗时 ${Date.now() - t0}ms` +
          (gitRes && gitRes.ok ? ` / 已同步 ${gitRes.branch}` : gitRes && gitRes.skipped ? ` / Git 跳过(${gitRes.reason})` : '') +
          (state.lastGitError ? ` / ${state.lastGitError}` : '')
      );
      return { ok: true, ...saved, delta: state.lastDelta, push: pushed, git: gitRes };
    } catch (e) {
      state.lastError = e.message;
      state.lastOk = false;
      try {
        writeJson(STATE_FILE, { ...state, reason });
      } catch {
        /* 目录不可写时只能留在内存 */
      }
      console.warn('[backup] 失败:', e.message);
      return { ok: false, error: e.message };
    } finally {
      running = null;
    }
  })();
  return running;
}

/** 到点才执行：定时器与请求两条触发路径都走这里，天然去重 */
async function tick(reason = 'timer') {
  const due = Date.now() - (state.lastAt || 0) >= INTERVAL_MS;
  if (!due) return { ok: true, skipped: true, nextInMs: INTERVAL_MS - (Date.now() - state.lastAt) };
  return run(reason);
}

function hydrate() {
  const s = readJson(STATE_FILE, null);
  if (s && typeof s === 'object') Object.assign(state, s);
  const index = loadIndex();
  state.count = index.entries.length;
}

function start() {
  hydrate();
  // 启动时先补一次（沙箱可能已经停了很久），之后按 10 分钟粒度检查是否到点
  setTimeout(() => tick('boot').catch(() => {}), 8000).unref?.();
  // 首次配上 Git 同步（刚填好令牌）时立即推一次，不必空等到下一个整点
  if (backupGit.enabled() && !state.lastGitAt) {
    setTimeout(() => {
      if (state.lastGitAt) return; // 启动补跑刚同步过，不必重复
      run('boot-git').catch(() => {});
    }, 12000).unref?.();
  }
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick('timer').catch(() => {}), CHECK_MS);
  timer.unref?.();
}

/**
 * 组装精简快照：五份清单各成一段，便于单独取用。
 *   nodes    节点清单（身份信息，几乎不变）
 *   status   状态清单（可用性判定与实测指标）
 *   reports  上报清单（用户提交与审核结果）
 *   monitor  监控清单（请求趋势、组件统计、事件与最近检测日志）
 *   netcheck 检测清单（访客网络检测统计）
 */
function buildSlim(bundle) {
  const parseRaw = (raw) => {
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const files = (bundle && bundle.files) || {};
  const st = parseRaw(files['state.json'] && files['state.json'].raw) || {};
  const hosts = Array.isArray(st.hosts) && st.hosts.length ? st.hosts : bundle.hosts || [];
  const reports = Array.isArray(bundle.reports) ? bundle.reports : [];

  const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);

  return {
    kind: 'github-accel-slim',
    schemaVersion: 1,
    at: bundle.at,
    site: {
      round: st.round || 0,
      updatedAt: st.updatedAt || null,
      startedAt: st.startedAt || null,
      uptimeSec: st.uptime || null,
    },
    counts: {
      nodes: hosts.length,
      reports: reports.length,
      checks: hosts.reduce((s, h) => s + (h.checks || 0), 0),
    },
    nodes: hosts.map((h) => ({
      host: h.host,
      name: h.name || '',
      baseUrl: h.baseUrl || '',
      kind: h.kind || '',
      source: h.source || '',
    })),
    status: hosts.map((h) => ({
      host: h.host,
      status: h.status || '',
      httpCode: h.httpCode || 0,
      latencyMs: h.latencyMs || 0,
      speedBps: h.speedBps || 0,
      checks: h.checks || 0,
      okChecks: h.okChecks || 0,
      failStreak: h.failStreak || 0,
      slowStreak: h.slowStreak || 0,
      webOk: Boolean(h.webOk),
      lastCheckedAt: h.lastCheckedAt || null,
      lastOkAt: h.lastOkAt || null,
      removedAt: h.removedAt || null,
      removedReason: h.removedReason || '',
    })),
    reports,
    monitor: {
      trend: Array.isArray(st.trend) ? st.trend : [],
      events: cap(st.events, SLIM_LIMIT.events),
      logs: cap(st.logs, SLIM_LIMIT.logs),
      compDaily: st.compDaily || {},
      compHour: st.compHour || {},
      crawl: st.crawl || {},
      crawlLog: cap(st.crawlLog, SLIM_LIMIT.crawlLog),
      lastFullAt: st.lastFullAt || null,
      lastSampleAt: st.lastSampleAt || null,
    },
    netcheck: parseRaw(files['netcheck-stats.json'] && files['netcheck-stats.json'].raw) || null,
  };
}

/** 按修改时间保留最新 n 份，删掉其余 */
function pruneByMtime(dir, n) {
  try {
    const items = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const it of items.slice(n)) {
      try {
        fs.unlinkSync(path.join(dir, it.f));
      } catch {
        /* 已删除 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
}

/**
 * 写精简快照：小时级一份 + 当天一份（同一天覆盖同一个文件）。
 */
function saveSlim(bundle) {
  if (!SLIM_ENABLED) return null;
  try {
    const slim = buildSlim(bundle);
    const text = JSON.stringify(slim);
    const local = new Date(bundle.at);
    const stampStr = stamp(local);
    const day = `${local.getFullYear()}${pad(local.getMonth() + 1)}${pad(local.getDate())}`;

    fs.mkdirSync(SLIM_DIR, { recursive: true });
    fs.mkdirSync(SLIM_DAILY_DIR, { recursive: true });
    const hourly = path.join(SLIM_DIR, `github-accel-${stampStr}.json`);
    fs.writeFileSync(hourly, text);
    // 当天只留一份：同一天多次运行直接覆盖，避免把磁盘塞满
    fs.writeFileSync(path.join(SLIM_DAILY_DIR, `github-accel-${day}.json`), text);

    pruneByMtime(SLIM_DIR, SLIM_KEEP);
    pruneByMtime(SLIM_DAILY_DIR, SLIM_DAILY_KEEP);

    return { bytes: Buffer.byteLength(text), file: path.basename(hourly), day: `github-accel-${day}.json` };
  } catch (e) {
    return { error: e.message };
  }
}

function slimInfo() {
  const count = (dir) => {
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  };
  const bytes = (dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .reduce((s, f) => {
          try {
            return s + fs.statSync(path.join(dir, f)).size;
          } catch {
            return s;
          }
        }, 0);
    } catch {
      return 0;
    }
  };
  return {
    enabled: SLIM_ENABLED,
    hourly: { dir: SLIM_DIR, keep: SLIM_KEEP, count: count(SLIM_DIR), bytes: bytes(SLIM_DIR) },
    daily: { dir: SLIM_DAILY_DIR, keep: SLIM_DAILY_KEEP, count: count(SLIM_DAILY_DIR), bytes: bytes(SLIM_DAILY_DIR) },
  };
}

function info() {
  const index = loadIndex();
  return {
    dir: DIR,
    keep: KEEP,
    intervalHours: Math.round(INTERVAL_MS / 3600000),
    enabled: true,
    webhook: Boolean(WEBHOOK),
    git: backupGit.info(),
    slim: slimInfo(),
    lastAt: state.lastAt ? new Date(state.lastAt).toISOString() : null,
    lastOk: Boolean(state.lastOk),
    lastError: state.lastError || '',
    lastGitError: state.lastGitError || '',
    lastGitAt: state.lastGitAt ? new Date(state.lastGitAt).toISOString() : null,
    lastSlimAt: state.lastSlimAt ? new Date(state.lastSlimAt).toISOString() : null,
    lastSlimBytes: state.lastSlimBytes || 0,
    lastFile: state.lastFile || '',
    snapshots: index.entries.length,
    totalBytes: index.entries.reduce((s, e) => s + (e.bytes || 0), 0),
    recent: index.entries.slice(0, 5).map((e) => ({
      at: e.at,
      file: e.file,
      bytes: e.bytes,
      hosts: e.hosts,
      reports: e.reports,
    })),
  };
}

module.exports = { start, tick, run, info, collect, diff, buildSlim, slimInfo, DIR };
