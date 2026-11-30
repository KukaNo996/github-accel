'use strict';

/**
 * 节点订阅中心
 *
 * 与「自动爬取」的分工：
 *   crawler.js  —— 固定内置来源，兜底式发现（硬编码，便于长期稳定运行）
 *   subscriptions.js —— 可配置来源，支持页面/工具站/GitHub/Gitee，按各自周期独立调度
 *
 * 一条订阅源从抓取到入库的完整链路：
 *   抓取（失败按指数退避重试）→ 提取域名 → 格式校验与归一化 → 去重
 *   → 可用性/延迟实测 → 仅通过者入库并标注来源 → 写更新日志
 *
 * 任何环节失败都不会影响已有节点：只有「新增」这一种写操作，不修改、不删除既有条目。
 */

const fs = require('fs');
const path = require('path');
const { request, pool } = require('./net');
const { extractHosts, normalizeHost, prettyName } = require('./crawler');
const { quickCheck } = require('./checks');
const { EXCLUDE_HOSTS } = require('./catalog');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'subscriptions.json');

const MIN_INTERVAL = 30 * 60 * 1000;
const MAX_BACKOFF = 6 * 60 * 60 * 1000;
const MAX_LOG = 60;
const MAX_CANDIDATES = 30;

/* ------------------------------ 默认订阅源 ------------------------------ */

/** kind: page(公开页面) / tool(工具站) / github(GitHub 原始文件) / gitee(Gitee 原始文件) */
const DEFAULT_SOURCES = [
  {
    id: 'moretools',
    label: 'moretools GitHub 加速节点页',
    kind: 'tool',
    url: 'https://www.moretools.app/zh-CN/github-proxy',
    intervalMs: 6 * 60 * 60 * 1000,
    trust: 'list',
    enabled: true,
  },
  {
    id: 'ghproxy-link',
    label: 'ghproxy.link 发布页',
    kind: 'page',
    url: 'https://ghproxy.link/',
    intervalMs: 6 * 60 * 60 * 1000,
    trust: 'strong',
    enabled: true,
  },
  {
    id: 'gh-proxy-home',
    label: 'gh-proxy.com 首页',
    kind: 'tool',
    url: 'https://gh-proxy.com/',
    intervalMs: 12 * 60 * 60 * 1000,
    trust: 'strong',
    enabled: true,
  },
  {
    id: 'hiwiki',
    label: 'git.hiwiki.org 镜像清单',
    kind: 'page',
    url: 'https://git.hiwiki.org/data/mirror-speeds.json',
    intervalMs: 3 * 60 * 60 * 1000,
    trust: 'list',
    enabled: true,
  },
  {
    id: 'ghproxy-check',
    label: 'SharerMax/ghproxy-check 清单',
    kind: 'github',
    url: 'https://raw.githubusercontent.com/SharerMax/ghproxy-check/HEAD/README.md',
    intervalMs: 12 * 60 * 60 * 1000,
    trust: 'list',
    enabled: true,
  },
  {
    id: 'cn-mirrors',
    label: 'dsh CN-MIRRORS 清单',
    kind: 'github',
    url: 'https://raw.githubusercontent.com/leiyiqi070630-arch/dsh-tia-mcp-plugin/master/docs/CN-MIRRORS.md',
    intervalMs: 12 * 60 * 60 * 1000,
    trust: 'list',
    enabled: true,
  },
  {
    id: 'gitee-mirrors',
    label: 'Gitee 镜像清单',
    kind: 'gitee',
    url: 'https://gitee.com/mirrors/gh-proxy/raw/master/README.md',
    intervalMs: 12 * 60 * 60 * 1000,
    trust: 'strong',
    enabled: false, // 该仓库并不总是维护节点列表，默认关闭，保留配置位
  },
];

/* ------------------------------ 持久化 ------------------------------ */

function blankStore() {
  return { sources: DEFAULT_SOURCES.map((s) => ({ ...s })), log: [] };
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && Array.isArray(raw.sources)) {
      // 合并内置源：新增的内置源自动补进来，用户自定义的不丢
      const byId = new Map(raw.sources.map((s) => [s.id, s]));
      for (const d of DEFAULT_SOURCES) {
        if (!byId.has(d.id)) byId.set(d.id, { ...d });
      }
      return { sources: [...byId.values()], log: Array.isArray(raw.log) ? raw.log : [] };
    }
  } catch {
    /* 首次启动 */
  }
  return blankStore();
}

const store = load();
let saveTimer = null;

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(store, null, 2));
    } catch (e) {
      console.warn('[subs] 订阅配置写入失败:', e.message);
    }
  }, 600);
}

/* ------------------------------ 抓取 ------------------------------ */

/** GitHub / Gitee 原始文件在不同网络下常需镜像转发 */
function candidatesForSource(src, proxies) {
  const urls = [];
  if (src.kind === 'github') {
    urls.push(src.url);
    for (const p of proxies) urls.push(p + src.url);
  } else if (src.kind === 'gitee') {
    urls.push(src.url);
  } else {
    urls.push(src.url);
  }
  return [...new Set(urls)];
}

async function fetchSource(src, proxies) {
  let lastErr = '抓取失败';
  for (const u of candidatesForSource(src, proxies)) {
    const r = await request(u, {
      maxBytes: 800 * 1024,
      keepBody: 800 * 1024,
      timeoutMs: 15000,
    });
    if (r.ok && r.body && r.body.length > 120) return { body: r.body, url: u };
    lastErr = r.error || `HTTP ${r.code || 0}`;
  }
  throw new Error(lastErr);
}

/** 提取 + 校验 + 归一化，返回去重后的全部候选域名（不在此处截断） */
function pickHosts(body, src) {
  const { all, strong } = extractHosts(body);
  const base = src.trust === 'list' ? all : strong;
  const out = [];
  for (const raw of base) {
    const h = normalizeHost(raw);
    if (!h) continue;
    if (EXCLUDE_HOSTS.has(h)) continue;
    if (h === normalizeHost(src.url)) continue;
    out.push(h);
  }
  return [...new Set(out)];
}

/* ------------------------------ 单源执行 ------------------------------ */

function engineRef() {
  // 延迟 require，避免 engine ↔ subscriptions 循环依赖
  return require('./engine');
}

async function runSource(id, opts = {}) {
  const src = store.sources.find((s) => s.id === id);
  if (!src) return { ok: false, error: '订阅源不存在' };
  if (!src.enabled && !opts.force) return { ok: false, error: '订阅源已停用' };

  const started = Date.now();
  const entry = {
    at: new Date().toISOString(),
    sourceId: src.id,
    label: src.label,
    ok: false,
    fetched: 0,
    candidates: 0,
    passed: 0,
    added: 0,
    hosts: [],
    error: '',
    durationMs: 0,
  };

  try {
    const eng = engineRef();
    const proxies = (eng.state.hosts || [])
      .filter((h) => h.status === 'fast' || h.status === 'ok')
      .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
      .slice(0, 3)
      .map((h) => h.baseUrl.replace(/\/+$/, '') + '/');

    const { body } = await fetchSource(src, proxies);
    entry.fetched = body.length;

    const hosts = pickHosts(body, src);
    entry.candidates = hosts.length;

    // 关键：先剔除已收录的，再截断待测数量。
    // 否则清单前面的都是老节点时，后面的新节点永远轮不到实测。
    const known = new Set((eng.state.hosts || []).map((h) => h.host));
    const fresh = hosts.filter((h) => !known.has(h)).slice(0, MAX_CANDIDATES);
    entry.newCandidates = fresh.length;

    const passed = [];
    await pool(fresh, 3, async (host) => {
      // 清单里大量域名已失效，quickCheck 内部已有 12s 超时兜底
      const res = await quickCheck(host);
      if (res && res.ok) {
        passed.push({ host, kind: res.kind || 'download', latencyMs: res.latencyMs || 0 });
      }
    });

    entry.passed = passed.length;

    // 逐条入库：已存在的直接跳过（去重），只新增
    for (const p of passed) {
      const added = await eng.ingestCandidate({
        host: p.host,
        name: prettyName(p.host),
        baseUrl: `https://${p.host}/`,
        kind: p.kind,
        source: 'sub:' + src.id,
        sourceLabel: src.label,
      });
      if (added) {
        entry.added += 1;
        entry.hosts.push(p.host);
      }
    }

    entry.ok = true;
    src.lastOkAt = entry.at;
    src.failStreak = 0;
    src.lastError = '';
  } catch (e) {
    entry.error = (e && e.message) || '未知错误';
    src.lastError = entry.error;
    src.failStreak = (src.failStreak || 0) + 1;
  }

  entry.durationMs = Date.now() - started;
  src.lastRunAt = entry.at;
  src.lastFound = entry.candidates;
  src.lastAdded = entry.added;
  src.nextRunAt = new Date(
    Date.now() + Math.min((src.intervalMs || MIN_INTERVAL) * Math.pow(2, Math.min(src.failStreak || 0, 3)), MAX_BACKOFF)
  ).toISOString();

  store.log.unshift(entry);
  if (store.log.length > MAX_LOG) store.log.length = MAX_LOG;
  save();

  return { ok: entry.ok, ...entry };
}

/** 到期的订阅源逐个执行；供定时器调用 */
async function runDue() {
  const now = Date.now();
  const due = store.sources.filter((s) => {
    if (!s.enabled) return false;
    const next = s.nextRunAt ? new Date(s.nextRunAt).getTime() : 0;
    return !next || next <= now;
  });

  const results = [];
  for (const s of due) {
    // 串行执行，避免同时抓取多个来源给目标站造成压力
    // eslint-disable-next-line no-await-in-loop
    results.push(await runSource(s.id));
  }
  return results;
}

/* ------------------------------ 管理接口 ------------------------------ */

function list() {
  return {
    sources: store.sources.map((s) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      url: s.url,
      enabled: Boolean(s.enabled),
      trust: s.trust || 'strong',
      intervalMs: s.intervalMs || MIN_INTERVAL,
      lastRunAt: s.lastRunAt || null,
      lastOkAt: s.lastOkAt || null,
      nextRunAt: s.nextRunAt || null,
      lastError: s.lastError || '',
      failStreak: s.failStreak || 0,
      lastFound: s.lastFound || 0,
      lastAdded: s.lastAdded || 0,
    })),
    log: store.log.slice(0, 30),
  };
}

function validUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:';
  } catch {
    return false;
  }
}

function add(input) {
  const url = String((input && input.url) || '').trim();
  if (!validUrl(url)) return { ok: false, error: '请填写合法的 http(s) 地址' };

  const kind = ['page', 'tool', 'github', 'gitee'].includes(input.kind) ? input.kind : 'page';
  const host = normalizeHost(url);
  if (!host) return { ok: false, error: '地址格式不支持' };

  const id = String(input.id || host.replace(/[^a-z0-9]+/gi, '-')).slice(0, 40);
  if (store.sources.some((s) => s.id === id)) return { ok: false, error: '该订阅源已存在' };

  const src = {
    id,
    label: String(input.label || host).slice(0, 60),
    kind,
    url,
    trust: input.trust === 'list' ? 'list' : 'strong',
    intervalMs: Math.max(MIN_INTERVAL, Number(input.intervalMs) || 6 * 60 * 60 * 1000),
    enabled: input.enabled !== false,
    failStreak: 0,
  };
  store.sources.push(src);
  save();
  return { ok: true, source: src };
}

function update(id, patch) {
  const s = store.sources.find((x) => x.id === id);
  if (!s) return { ok: false, error: '订阅源不存在' };
  if (patch) {
    if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled;
    if (patch.label) s.label = String(patch.label).slice(0, 60);
    if (patch.url && validUrl(patch.url)) s.url = patch.url;
    if (patch.intervalMs) s.intervalMs = Math.max(MIN_INTERVAL, Number(patch.intervalMs) || s.intervalMs);
    if (patch.trust === 'list' || patch.trust === 'strong') s.trust = patch.trust;
  }
  save();
  return { ok: true, source: s };
}

function remove(id) {
  const i = store.sources.findIndex((s) => s.id === id);
  if (i < 0) return { ok: false, error: '订阅源不存在' };
  const [removed] = store.sources.splice(i, 1);
  save();
  return { ok: true, removed: removed.id };
}

/** 订阅输出：把当前节点库整理成可被外部订阅的清单 */
function exportFeed(hosts) {
  const list = (hosts || [])
    .filter((h) => h.status !== 'removed')
    .map((h) => ({
      host: h.host,
      baseUrl: h.baseUrl,
      kind: h.kind,
      status: h.status,
      latencyMs: h.latencyMs || 0,
      speedBps: h.speedBps || 0,
      source: h.source || 'seed',
    }));
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    count: list.length,
    nodes: list,
  };
}

module.exports = { list, add, update, remove, runSource, runDue, exportFeed, store };
