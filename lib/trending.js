'use strict';

/**
 * GitHub 榜单数据
 *
 *  1) week  本周新增 star 最快（前 30）
 *     - 本周新建的仓库：star 总量即本周新增
 *     - 老仓库：与本周基线快照对比得出真实增量
 *  2) all   历史高星总榜（前 30，按总 star 排序）
 *
 * 两份榜单都落盘缓存，页面进来直接读缓存，不重复抓取。
 */

const fs = require('fs');
const path = require('path');
const moderation = require('./moderation');
const { request } = require('./net');
const engine = require('./engine');
const zhintro = require('./zhintro');

const { DATA_DIR } = require('./datadir');
const FILES = {
  week: path.join(DATA_DIR, 'trending-week.json'),
  all: path.join(DATA_DIR, 'trending-all.json'),
};
const SNAP_FILE = path.join(DATA_DIR, 'star-snapshots.json');

const TTL = { week: 2 * 60 * 60 * 1000, all: 12 * 60 * 60 * 1000 };
const MANUAL_COOLDOWN = 5 * 60 * 1000;
const SEARCH_PAGES = { week: 2, all: 5 }; // GitHub 搜索最多返回 1000 条，这里按页累加
const PER_PAGE = 100;

const cache = { week: null, all: null };
const building = { week: null, all: null };
const lastManual = { week: 0, all: 0 };

/* ------------------------- 时间 ------------------------- */

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
}

/** 当前自然周（周一 00:00 起） */
function currentWeek(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = d.getDay() || 7;
  const start = new Date(d);
  start.setDate(d.getDate() - (dow - 1));
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return {
    start,
    end,
    key: `${start.getFullYear()}W${pad(isoWeek(start))}`,
    label: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} ~ ${end.getFullYear()}-${pad(
      end.getMonth() + 1
    )}-${pad(end.getDate())}`,
    weekNo: isoWeek(start),
  };
}

function isoWeeksInYear(y) {
  return isoWeek(new Date(y, 11, 28));
}

function prevWeekKey(key) {
  const m = /^(\d{4})W(\d{2})$/.exec(key);
  if (!m) return '';
  let y = +m[1];
  let w = +m[2] - 1;
  if (w < 1) {
    y -= 1;
    w = isoWeeksInYear(y);
  }
  return `${y}W${pad(w)}`;
}

function recentWeekKeys(currentKey, n) {
  const keys = [currentKey];
  let k = currentKey;
  for (let i = 1; i < n; i++) {
    k = prevWeekKey(k);
    keys.push(k);
  }
  return keys;
}

/* ------------------------- 存取 ------------------------- */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch (e) {
    console.warn('[trending] 写入失败:', e.message);
  }
}

/* ------------------------- GitHub API ------------------------- */

function apiJson(r) {
  if (!r || !r.body) return null;
  try {
    const j = JSON.parse(r.body);
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

function ghHeaders() {
  const h = { Accept: 'application/vnd.github+json' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function ghApi(apiPath) {
  const attempts = [];
  const headers = ghHeaders();

  // 搜索接口单页 100 条时正文约 200–300KB，GitHub 常在 12–20 秒才传完。
  // 只要正文能解析成完整 JSON 就应采纳，不能仅凭「整体超时」把有效数据丢掉。
  const direct = await request('https://api.github.com' + apiPath, {
    maxBytes: 1200 * 1024,
    keepBody: 1200 * 1024,
    timeoutMs: 8000, // 上游不可达时快速失败，避免接口长时间挂起
    headers,
  });
  const dj = apiJson(direct);
  if (dj && (Array.isArray(dj.items) || dj.total_count != null)) return dj;
  if (dj && dj.message) attempts.push(`直连 ${direct.code || direct.error}: ${dj.message}`);
  else attempts.push(`直连 ${direct.error || direct.code} ${direct.totalMs}ms`);

  // 镜像通常只代理 github.com 文件，对 api.github.com 支持有限，仅保留一个兜底。
  const proxies = engine.state.hosts
    .filter((h) => h.status === 'fast' || h.status === 'ok')
    .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
    .slice(0, 1)
    .map((h) => h.baseUrl);

  for (const p of proxies) {
    let host = p;
    try {
      host = new URL(p).host;
    } catch {
      /* 保留原始值 */
    }
    const r = await request(p + 'https://api.github.com' + apiPath, {
      maxBytes: 1200 * 1024,
      keepBody: 1200 * 1024,
      timeoutMs: 6000,
      headers,
    });
    const j = apiJson(r);
    if (j && Array.isArray(j.items)) return j;
    attempts.push(`镜像 ${host} ${r.error || r.code}`);
  }

  throw new Error('GitHub 接口暂时不可用（' + attempts.join('；') + '）');
}

/** 刷星、捆绑软件等垃圾仓库 */
const SPAM_RE =
  /(-x64|-win64|-win32|portable|cheat|crack|keygen|activator|repack|mod-menu|sideload|torrent|free-download|loader|cracked|autofarm|-script)/i;

// 描述里出现的"搬运安装包"模板话术，基本只出现在改包/刷星仓库
const DESC_TEMPLATE_RE =
  /(standalone (windows|macos|win|linux)|low-latency rpc|script hub|auto[- ]?farm|bypass (ban|hwid)|unlock(ed)? (premium|pro)|pre-?activated|no virus|direct download|full version)/i;

// 随机词 + 数字的账号名（如 egretprairie62787），批量注册的典型特征
const OWNER_RANDOM_RE = /^[a-z]{6,}\d{3,}$/i;

function looksSpam(r) {
  if (SPAM_RE.test(r.fullName) || SPAM_RE.test(r.name || '')) return true;
  if (DESC_TEMPLATE_RE.test(r.description || '')) return true;
  if (OWNER_RANDOM_RE.test(r.owner || '')) return true;
  if (!r.description || r.description.length < 10) return true;
  return false;
}

function mapRepo(it) {
  const r = {
    fullName: it.full_name,
    name: it.name,
    owner: it.owner && it.owner.login,
    url: it.html_url,
    description: (it.description || '').trim(),
    language: it.language || '',
    stars: it.stargazers_count || 0,
    forks: it.forks_count || 0,
    createdAt: it.created_at || '',
    pushedAt: it.pushed_at || '',
  };
  r.blocked = moderation.repoBlocked(r);
  return r;
}

/* ------------------------- 中文简介 ------------------------- */

/**
 * 给榜单条目补中文介绍：中文 description 优先，其次中文 README，最后退回英文。
 * 失败不影响榜单本身，最多是文案保持英文。
 */
async function enrichZh(list) {
  if (!Array.isArray(list) || !list.length) return;
  try {
    const proxies = engine.state.hosts
      .filter((h) => (h.status === 'fast' || h.status === 'ok') && (h.kind === 'download' || h.kind === 'both'))
      .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
      .slice(0, 2)
      .map((h) => h.baseUrl);
    await zhintro.enrich(list, { proxies, budgetMs: 35000 });
  } catch (e) {
    console.warn('[trending] 中文简介补全失败:', e.message);
  }
}

/* ------------------------- 本周增长榜 ------------------------- */

async function buildWeek() {
  const week = currentWeek();
  const warnings = [];
  const snapshots = readJson(SNAP_FILE, {});
  const items = new Map();
  const prevKey = prevWeekKey(week.key);
  const nowIso = new Date().toISOString();
  let baselineAt = null;
  let filtered = 0;
  let createdOk = false;
  let snapshotOk = false;

  // A. 本周新建的仓库：star 总量即本周新增
  try {
    const q = `created:>=${dayKey(week.start)} stars:>=5`;
    const j = await ghApi(`/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_PAGE}`);
    createdOk = true;
    for (const it of j.items || []) {
      const r = mapRepo(it);
      if (r.blocked || r.stars < 25 || looksSpam(r)) {
        if (looksSpam(r)) filtered += 1;
        continue;
      }
      items.set(r.fullName, { ...r, weekDelta: r.stars, deltaSource: 'created-this-week' });
    }
  } catch (e) {
    warnings.push('本周新建仓库获取失败：' + e.message);
  }

  // B. 头部老仓库：与基线快照对比（翻页累加，尽量覆盖更多仓库）
  try {
    const q = `stars:>3000 pushed:>${dayKey(new Date(week.start.getTime() - 14 * 86400000))}`;
    const seen = new Set();

    for (let p = 1; p <= SEARCH_PAGES.week; p++) {
      const j = await ghApi(
        `/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_PAGE}&page=${p}`
      );
      snapshotOk = true;
      const batch = j.items || [];
      if (!batch.length) break;
      if (p > 1 && batch.every((it) => seen.has(it.full_name))) break; // 结果已重复，停止翻页
      for (const it of batch) seen.add(it.full_name);

      for (const it of batch) {
        const r = mapRepo(it);
        if (r.blocked || looksSpam(r)) continue;
        const snap = snapshots[r.fullName] || {};

        let baseStars = null;
        let baseAt = null;
        const prev = snap[prevKey];
        if (prev != null) {
          baseStars = typeof prev === 'number' ? prev : prev.stars;
          baseAt = typeof prev === 'number' ? week.start.toISOString() : prev.at;
        } else {
          const cur = snap[week.key];
          // 旧版纯数字没有可靠采集时间，不能当作基线，直接跳过并在下面重建
          if (cur != null && typeof cur !== 'number') {
            if (Date.now() - new Date(cur.at).getTime() >= 10 * 60 * 1000) {
              baseStars = cur.stars;
              baseAt = cur.at;
            }
          }
        }

        if (baseStars != null && r.stars > baseStars) {
          const delta = r.stars - baseStars;
          const exist = items.get(r.fullName);
          if (!exist || delta > exist.weekDelta) {
            items.set(r.fullName, { ...r, weekDelta: delta, deltaSource: 'snapshot', baselineAt: baseAt });
          }
          if (!baselineAt || new Date(baseAt) < new Date(baselineAt)) baselineAt = baseAt;
        }

        if (snap[week.key] == null) {
          snapshots[r.fullName] = { ...snap, [week.key]: { stars: r.stars, at: nowIso } };
        } else if (typeof snap[week.key] === 'number') {
          snapshots[r.fullName] = { ...snap, [week.key]: { stars: r.stars, at: nowIso } };
        }
      }

      if (batch.length < PER_PAGE) break;
    }
  } catch (e) {
    warnings.push('历史仓库数据获取失败：' + e.message);
  }

  // 两个数据源都失败时不能返回空榜单：否则会用空结果覆盖可用缓存，
  // 页面还会误显示「正在积累基线」。交给 get() 回退到旧缓存并标记 stale。
  if (!createdOk && !snapshotOk) {
    const err = new Error('GitHub 数据源暂时不可用');
    err.warnings = warnings;
    throw err;
  }

  // 快照只保留最近 6 周
  const weekKeys = recentWeekKeys(week.key, 6);
  for (const name of Object.keys(snapshots)) {
    const keep = {};
    for (const k of weekKeys) if (snapshots[name][k] != null) keep[k] = snapshots[name][k];
    if (Object.keys(keep).length) snapshots[name] = keep;
    else delete snapshots[name];
  }
  writeJson(SNAP_FILE, snapshots);

  const list = [...items.values()]
    .filter((r) => r.weekDelta > 0)
    .sort((a, b) => b.weekDelta - a.weekDelta || b.stars - a.stars)
    .map((r, i) => ({ rank: i + 1, ...r, weekDelta: r.weekDelta }));

  await enrichZh(list);

  return {
    type: 'week',
    at: new Date().toISOString(),
    weekKey: week.key,
    weekLabel: week.label,
    weekNo: week.weekNo,
    baselineAt,
    items: list,
    warnings,
    coverage: {
      createdThisWeek: list.filter((r) => r.deltaSource === 'created-this-week').length,
      snapshot: list.filter((r) => r.deltaSource === 'snapshot').length,
    },
    notice: list.length
      ? ''
      : filtered > 0
        ? `本期新增仓库里有多数为刷星或搬运类仓库（已过滤 ${filtered} 个），真实增长还在累积，稍后自动重算。`
        : '正在积累 star 基线：刚建立基线时需要一段时间才能算出真实周增量，通常 1–2 小时后会出现榜单。',
  };
}

/* ------------------------- 历史高星总榜 ------------------------- */

async function buildAll() {
  const seen = new Set();
  const items = [];

  for (let p = 1; p <= SEARCH_PAGES.all; p++) {
    const j = await ghApi(
      `/search/repositories?q=stars:%3E10000&sort=stars&order=desc&per_page=${PER_PAGE}&page=${p}`
    );
    const batch = j.items || [];
    if (!batch.length) break;

    let fresh = 0;
    for (const it of batch) {
      if (seen.has(it.full_name)) continue;
      seen.add(it.full_name);
      fresh += 1;
      const r = mapRepo(it);
      if (r.blocked || looksSpam(r)) continue;
      items.push({ ...r, weekDelta: null, deltaSource: 'all-time' });
    }

    if (batch.length < PER_PAGE || fresh === 0) break;
  }

  if (!items.length) throw new Error('高星榜数据为空');

  const allList = items.map((r, i) => ({ rank: i + 1, ...r }));
  await enrichZh(allList);

  return {
    type: 'all',
    at: new Date().toISOString(),
    items: allList,
    warnings: [],
    notice: '',
  };
}

/* ------------------------- 统一出口 ------------------------- */

const BUILDERS = { week: buildWeek, all: buildAll };

async function get(type = 'week', { force = false } = {}) {
  const kind = type === 'all' ? 'all' : 'week';

  if (!cache[kind]) cache[kind] = readJson(FILES[kind], null);

  const fresh = cache[kind] && Date.now() - new Date(cache[kind].at).getTime() < TTL[kind];
  if (fresh && !force) return { ok: true, cached: true, data: cache[kind] };

  if (force) {
    const gap = Date.now() - lastManual[kind];
    if (gap < MANUAL_COOLDOWN) {
      return {
        ok: !!cache[kind],
        cached: true,
        data: cache[kind],
        error: `刷新过于频繁，请 ${Math.ceil((MANUAL_COOLDOWN - gap) / 1000)} 秒后再试`,
      };
    }
    lastManual[kind] = Date.now();
  }

  if (building[kind]) {
    const d = await building[kind].catch((e) => {
      throw e;
    });
    return { ok: true, cached: false, data: d };
  }

  building[kind] = (async () => {
    try {
      const data = await BUILDERS[kind]();
      cache[kind] = data;
      writeJson(FILES[kind], data);
      return data;
    } finally {
      building[kind] = null;
    }
  })();

  try {
    const data = await building[kind];
    return { ok: true, cached: false, data };
  } catch (e) {
    const fallback = cache[kind] || readJson(FILES[kind], null);
    if (fallback && fallback.items && fallback.items.length) {
      return { ok: true, cached: true, stale: true, warning: e.message, data: fallback };
    }
    return { ok: false, error: e.message || '榜单生成失败', data: null };
  }
}

function restore() {
  for (const k of ['week', 'all']) {
    const d = readJson(FILES[k], null);
    if (d && d.items) {
      cache[k] = d;
      console.log(`[trending] 载入缓存 ${k}: ${d.items.length} 项`);
    }
  }
}

/** 只读当前缓存状态，不触发抓取（供服务状态页使用） */
function status() {
  const out = {};
  for (const k of ['week', 'all']) {
    const d = cache[k] || readJson(FILES[k], null);
    out[k] = d ? { at: d.at, count: (d.items || []).length } : { at: null, count: 0 };
  }
  return out;
}

/** 读取前再过滤一遍：缓存是小时级 TTL，规则更新后不能等重建才生效 */
function sanitizeBundle(data) {
  if (!data || !Array.isArray(data.items)) return data;
  const kept = data.items.filter((it) => !moderation.repoBlocked(it));
  if (kept.length === data.items.length) return data;
  return { ...data, items: kept };
}

async function getFiltered(type, opts) {
  const r = await get(type, opts);
  if (r && r.data) r.data = sanitizeBundle(r.data);
  return r;
}

module.exports = { get: getFiltered, restore, status, currentWeek };
