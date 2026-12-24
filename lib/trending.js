'use strict';

/**
 * GitHub 榜单数据
 *
 *  1) week  本周新增 star 最快（前 30）
 *     - 本周新建的仓库：star 总量即本周新增
 *     - 老仓库：与本周基线快照对比得出真实增量
 *  2) zh    中文项目热榜（按本周新增 star 排序）
 *  3) all   历史高星总榜（前 30，按总 star 排序）
 *
 * 三份榜单由 lib/trending-scheduler.js 每天北京时间 07:00 依次抓取并落盘；
 * 页面与 /api/trending 只读缓存，不触发任何 GitHub 请求。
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
  zh: path.join(DATA_DIR, 'trending-zh.json'),
};
const SNAP_FILE = path.join(DATA_DIR, 'star-snapshots.json');
// 中文榜单独用一份基线：与 week 榜共用会在两侧并发写入时互相覆盖
const ZH_SNAP_FILE = path.join(DATA_DIR, 'zh-star-snapshots.json');

const SEARCH_PAGES = { week: 2, all: 5, zh: 2 }; // GitHub 搜索最多返回 1000 条，这里按页累加
// 单页条数：GitHub 上限 100。响应体随条数增长（100 条约 500–650KB），
// 网络较差时容易在收尾处断流导致 JSON 不完整，可用环境变量调低以换取稳定性。
const PER_PAGE = Math.min(100, Math.max(10, Number(process.env.TRENDING_PER_PAGE || 100)));

const cache = { week: null, all: null, zh: null };
// 每次只允许一个刷新任务在跑：调度器本身顺序执行，这里再兜一层并发保护
let refreshing = null;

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

const GH_API_BASE = 'https://api.github.com';
const DIRECT_TIMEOUT_MS = 10000; // 上游不可达时快速失败，避免接口长时间挂起
const MIRROR_TIMEOUT_MS = 6000;
const MAX_MIRROR_CANDIDATES = 8;
const MIRROR_FAIL_TTL_MS = 30 * 60 * 1000;
const MIRROR_OK_TTL_MS = 60 * 60 * 1000;

// 镜像对 api.github.com 的适配能力在进程内短期缓存：
// 404 / 非 JSON 的镜像后续页面直接跳过，成功的镜像优先复用，避免反复拖慢抓取。
const mirrorCapability = new Map();

function resetGhApiMirrorState() {
  mirrorCapability.clear();
}

function apiJson(r) {
  if (!r || !r.body) return null;
  try {
    const j = JSON.parse(r.body);
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

/** GitHub 搜索接口的有效响应：必须带 items 数组，total_count 若存在必须是数字 */
function isApiSearchPayload(j) {
  if (!j || typeof j !== 'object') return false;
  if (!Array.isArray(j.items)) return false;
  if (j.total_count != null && typeof j.total_count !== 'number') return false;
  return true;
}

function ghToken() {
  return String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
}

function ghHeaders(token) {
  const h = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function describeDirectFailure(r, j, token) {
  const code = r && (r.code || r.error || '');
  const msg = j && j.message ? String(j.message).replace(/\s+/g, ' ').trim() : '';
  if (msg) {
    let s = `直连 ${code}: ${msg}`;
    if (r && r.code === 403 && /rate limit/i.test(msg)) {
      s += token
        ? '（已配置 GITHUB_TOKEN 但该令牌仍被限流，请检查令牌是否有效、配额是否耗尽或稍后再试）'
        : '（未配置 GITHUB_TOKEN/GH_TOKEN，匿名搜索接口限流 60 次/小时；配置令牌并重启后可直接绕过该限流）';
    } else if (r && r.code === 401 && token) {
      s += '（GITHUB_TOKEN 可能无效或已过期，请检查）';
    }
    return s;
  }
  return `直连 ${(r && (r.error || r.code)) || '无响应'} ${(r && r.totalMs) || 0}ms`;
}

function mirrorFailureReason(r, j) {
  if (!r) return '无响应';
  if (r.error) return `${r.error}${r.totalMs ? ` ${r.totalMs}ms` : ''}`;
  const msg = j && j.message ? String(j.message).replace(/\s+/g, ' ').trim() : '';
  if (msg) return `HTTP ${r.code}: ${msg}`.slice(0, 160);
  return `HTTP ${r.code} 非 JSON 响应`;
}

/**
 * 从当前健康的镜像里挑选能代理 api.github.com 的候选，按速度从高到低排序，依次尝试、
 * 拿到有效响应即停止；近 30 分钟内已确认不支持 API 代理（404/非 JSON/超时等）的镜像
 * 直接跳过；近 1 小时内成功过的镜像排在最前，避免每个页面都重新试错。
 */
function buildMirrorCandidates(hosts, now = Date.now()) {
  const byBase = new Map();
  for (const h of hosts || []) {
    if (!h || (h.status !== 'fast' && h.status !== 'ok')) continue;
    let base = String(h.baseUrl || '').trim();
    if (!base) continue;
    if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
    if (!base.endsWith('/')) base += '/';
    if (!byBase.has(base)) byBase.set(base, h);
  }

  const scored = [];
  for (const [base, h] of byBase) {
    const host = hostOf(base);
    const st = mirrorCapability.get(base);
    const failed = st && st.failAt && now - st.failAt < MIRROR_FAIL_TTL_MS && st.failAt >= (st.okAt || 0);
    if (failed) continue;
    const recentlyOk = st && st.okAt && now - st.okAt < MIRROR_OK_TTL_MS && st.okAt > (st.failAt || 0);
    scored.push({
      baseUrl: base,
      host,
      rank: recentlyOk ? 0 : 1,
      speedBps: Number(h.speedBps) || 0,
    });
  }
  scored.sort((a, b) => a.rank - b.rank || b.speedBps - a.speedBps);
  return scored.slice(0, MAX_MIRROR_CANDIDATES);
}

function markMirrorOk(baseUrl, now = Date.now()) {
  const prev = mirrorCapability.get(baseUrl) || {};
  mirrorCapability.set(baseUrl, { okAt: now, failAt: prev.failAt || 0 });
}

function markMirrorFail(baseUrl, reason, now = Date.now()) {
  const prev = mirrorCapability.get(baseUrl) || {};
  mirrorCapability.set(baseUrl, { okAt: prev.okAt || 0, failAt: now, reason });
}

/**
 * 调用 GitHub 搜索接口：先直连（带 GITHUB_TOKEN/GH_TOKEN 时走认证配额），
 * 失败后按候选顺序尝试多个健康镜像；镜像只用来转发公开的搜索请求，
 * 绝不携带 GITHUB_TOKEN，避免把令牌发给第三方代理。
 */
async function ghApi(apiPath, opts = {}) {
  const req = opts.request || request;
  const hosts = opts.hosts !== undefined ? opts.hosts : engine.state.hosts;
  const attempts = [];
  const token = ghToken();
  const maxBytes = opts.maxBytes || 1200 * 1024;
  const read = { maxBytes, keepBody: maxBytes };

  // 搜索接口单页 100 条时正文约 200–300KB，GitHub 常在 12–20 秒才传完。
  // 只要正文能解析成完整 JSON 就应采纳，不能仅凭「整体超时」把有效数据丢掉。
  const direct = await req(GH_API_BASE + apiPath, {
    ...read,
    timeoutMs: opts.directTimeoutMs || DIRECT_TIMEOUT_MS,
    headers: ghHeaders(token),
  });
  const dj = apiJson(direct);
  if (isApiSearchPayload(dj)) return dj;
  attempts.push(describeDirectFailure(direct, dj, token));

  if (opts.mirrors !== false) {
    const candidates = opts.mirrors || buildMirrorCandidates(hosts);
    let budgetMs = opts.mirrorBudgetMs || 30000;
    for (const c of candidates) {
      if (budgetMs <= 0) break;
      const started = Date.now();
      const r = await req(c.baseUrl + GH_API_BASE + apiPath, {
        ...read,
        timeoutMs: Math.min(opts.mirrorTimeoutMs || MIRROR_TIMEOUT_MS, budgetMs),
        headers: ghHeaders(''),
      });
      budgetMs -= Date.now() - started;
      const j = apiJson(r);
      if (isApiSearchPayload(j)) {
        markMirrorOk(c.baseUrl);
        return j;
      }
      const reason = mirrorFailureReason(r, j);
      markMirrorFail(c.baseUrl, reason);
      attempts.push(`镜像 ${c.host} ${reason}`);
    }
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
        ? `本期新增仓库里有多数为刷星或搬运类仓库（已过滤 ${filtered} 个），真实增长还在累积，次日 07:00（北京时间）自动重算。`
        : '正在积累 star 基线：刚建立基线时需要到次日 07:00（北京时间）刷新后才能算出真实周增量。',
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

/* ------------------------- 中文项目热榜 ------------------------- */

const CJK_RE = /[\u4e00-\u9fa5]/;
/** GitHub 上中文项目最常用的几个官方 topic 标记 */
const ZH_TOPIC_SET = new Set(['chinese', 'zh', 'zh-cn', 'zh_cn', '中文', 'chinese-translation', 'chinese-language']);

function hasZhTopic(it) {
  const list = Array.isArray(it.topics) ? it.topics : [];
  return list.some((t) => ZH_TOPIC_SET.has(String(t).toLowerCase()));
}

/**
 * 中文项目判定（廉价版）：只读接口已返回的字段，不额外发请求。
 *
 * 依次看：中文 topic 标记 → 描述中文占比 → 仓库名/作者名含汉字。
 * 不把 in:readme 检索作为主来源：README 里出现「中文」二字的英文仓库极多
 * （多语言文档站、翻译清单），按 star 排序时它们会占据榜首，精度远低于 topic。
 */
function looksZhRepo(it) {
  if (hasZhTopic(it)) return true;
  if (zhintro.looksChinese(it.description)) return true;
  if (CJK_RE.test(it.name || '')) return true;
  // owner 两种形态都要认：接口原始数据是对象，mapRepo 之后是字符串
  const ownerName = typeof it.owner === 'string' ? it.owner : (it.owner && it.owner.login) || '';
  if (CJK_RE.test(ownerName)) return true;
  return false;
}

/**
 * 中文热榜：四个候选池合并后按中文特征过滤，再按本周新增 star 排序。
 *
 * 池子各自负责一类项目，单靠一个查询覆盖不全：
 *   1) topic:chinese        标了中文 topic 的项目（精度最高）
 *   2) in:description 中文   描述里就写着中文的项目（没打 topic 的那批）
 *   3) created 本周         新项目（只有它能在当周就体现增量）
 *   4) 活跃大项目           老项目靠基线快照算增量
 */
async function buildZh() {
  const week = currentWeek();
  const warnings = [];
  const snapshots = readJson(ZH_SNAP_FILE, {});
  const prevKey = prevWeekKey(week.key);
  const nowIso = new Date().toISOString();

  // 每池只取 1 页：未认证的 GitHub 搜索接口上限是 10 次/分钟，
  // 三个池子各 1 页共 3 次，给本周榜（3 次）与总榜（5 次）留出余量。
  //
  // 不再单列「近期活跃大项目」池：该查询按 star 排序时前 100 名几乎全是英文项目，
  // 过滤后新增命中接近 0，白占一次配额。活跃的中文大项目本来就被前两个池子覆盖。
  const pools = [
    { label: '中文 topic 项目', q: `topic:chinese stars:>200`, pages: 1 },
    { label: '中文描述项目', q: `中文 in:description stars:>200`, pages: 1 },
    { label: '本周新建项目', q: `created:>=${dayKey(week.start)} stars:>=5`, pages: 1 },
  ];

  const cand = new Map();
  let poolsOk = 0;

  for (const p of pools) {
    try {
      let got = 0;
      for (let page = 1; page <= p.pages; page++) {
        const j = await ghApi(
          `/search/repositories?q=${encodeURIComponent(p.q)}&sort=stars&order=desc&per_page=${PER_PAGE}&page=${page}`
        );
        const batch = j.items || [];
        if (!batch.length) break;
        poolsOk += 1;
        let fresh = 0;
        for (const it of batch) {
          if (!it || !it.full_name || cand.has(it.full_name)) continue;
          // 前两个池子本身就是中文定向检索，仍再过一遍判定以剔除误命中
          if (!looksZhRepo(it)) continue;
          cand.set(it.full_name, it);
          fresh += 1;
          got += 1;
        }
        if (batch.length < PER_PAGE) break;
        if (page > 1 && fresh === 0) break; // 已无新候选，停止翻页
      }
      if (!got) warnings.push(`${p.label}（${p.q}）本轮未取到新候选`);
    } catch (e) {
      warnings.push(`${p.label}获取失败：${e.message}`);
    }
  }

  if (!poolsOk) {
    const err = new Error('GitHub 数据源暂时不可用');
    err.warnings = warnings;
    throw err;
  }

  const items = new Map();
  for (const [full, it] of cand) {
    const r = mapRepo(it);
    if (r.blocked || looksSpam(r)) continue;
    if (r.stars < 25) continue;

    const snap = snapshots[full] || {};
    let baseStars = null;
    const prev = snap[prevKey];
    if (prev != null) baseStars = typeof prev === 'number' ? prev : prev.stars;

    const weekDelta = baseStars != null && r.stars > baseStars ? r.stars - baseStars : null;
    items.set(full, {
      ...r,
      weekDelta,
      deltaSource: weekDelta != null ? 'snapshot' : 'no-baseline',
      zhBy: hasZhTopic(it)
        ? 'topic:chinese'
        : zhintro.looksChinese(it.description)
          ? 'description'
          : 'name',
    });

    // 记录本周基线（只在首次见到时写入，之后不变，保证增量口径稳定）
    if (snap[week.key] == null || typeof snap[week.key] === 'number') {
      snapshots[full] = { ...snap, [week.key]: { stars: r.stars, at: nowIso } };
    }
  }

  // 基线只保留最近 6 周
  const weekKeys = recentWeekKeys(week.key, 6);
  for (const name of Object.keys(snapshots)) {
    const keep = {};
    for (const k of weekKeys) if (snapshots[name][k] != null) keep[k] = snapshots[name][k];
    if (Object.keys(keep).length) snapshots[name] = keep;
    else delete snapshots[name];
  }
  writeJson(ZH_SNAP_FILE, snapshots);

  const list = [...items.values()]
    .sort((a, b) => (b.weekDelta || 0) - (a.weekDelta || 0) || b.stars - a.stars)
    .map((r, i) => ({ rank: i + 1, ...r }));

  await enrichZh(list);

  const withDelta = list.filter((r) => r.weekDelta != null && r.weekDelta > 0).length;

  return {
    type: 'zh',
    at: new Date().toISOString(),
    weekKey: week.key,
    weekLabel: week.label,
    weekNo: week.weekNo,
    items: list,
    warnings,
    coverage: {
      candidates: cand.size,
      withDelta,
      noBaseline: list.length - withDelta,
    },
    // 增量基线要一周才能攒出来，首轮注定全是「无增量」。
    // 这个中间状态不必向用户解释——条目右侧已如实显示 ★ 总量，
    // 只在完全没有候选（接口不可用）时给出提示。
    notice: list.length ? '' : '本轮未取到中文项目候选：可能是 GitHub 接口限流，次日 07:00（北京时间）自动更新。',
  };
}

/* ------------------------- 统一出口 ------------------------- */

const BUILDERS = { week: buildWeek, all: buildAll, zh: buildZh };

function normalizeType(type) {
  return type === 'all' ? 'all' : type === 'zh' ? 'zh' : 'week';
}

/**
 * 只读缓存：先读内存，再读落盘文件；绝不触发 GitHub 抓取。
 * 还没有任何缓存时返回未就绪的空榜单，前端展示「每日 07:00 自动更新」。
 */
async function get(type = 'week') {
  const kind = normalizeType(type);
  if (!cache[kind]) cache[kind] = readJson(FILES[kind], null);

  const data = cache[kind];
  if (data && Array.isArray(data.items)) {
    // 已生成过的缓存原样返回（包括空列表与 notice，例如「正在积累基线」）
    const r = { ok: true, cached: true, ready: true, data };
    // 最近一次刷新失败、沿用旧缓存时把 stale 告警透传到接口响应，页面继续展示提示
    if (data.stale) {
      r.stale = true;
      r.warning = data.warning || '';
    }
    return r;
  }
  return {
    ok: true,
    cached: true,
    ready: false,
    data: {
      type: kind,
      at: null,
      items: [],
      warnings: [],
      notice: '榜单尚未生成，每天 07:00（北京时间）自动更新。',
    },
  };
}

/**
 * 重新抓取并落盘一份榜单，只供每日调度器调用。
 * 失败时回退旧缓存并标记 stale；旧缓存也没有才返回 ok:false。
 * 同一榜单并发调用共享同一个进行中的任务；不同榜单同时调用直接返回忙，
 * 保证同一时刻最多只有一个热榜抓取任务在打 GitHub。
 */
async function refresh(type = 'week') {
  const kind = normalizeType(type);
  if (refreshing) {
    if (refreshing.kind === kind) return refreshing.promise;
    // 全局串行：另一份榜单正在刷新时直接返回忙，避免并发打 GitHub，
    // 也避免把别的榜单结果误当成当前类型
    return { ok: false, busy: true, error: '已有榜单刷新任务在执行', data: null };
  }

  const promise = (async () => {
    try {
      const data = await BUILDERS[kind]();
      cache[kind] = data;
      writeJson(FILES[kind], data);
      return { ok: true, cached: false, stale: false, data };
    } catch (e) {
      const fallback = cache[kind] || readJson(FILES[kind], null);
      if (fallback && fallback.items && fallback.items.length) {
        // 把 stale 标记随旧缓存一起落盘，进程重启后页面仍能看到「沿用上次结果」的告警；
        // 下一次成功刷新会用新数据整体覆盖，标记自然清除。
        const marked = { ...fallback, stale: true, warning: e.message };
        cache[kind] = marked;
        writeJson(FILES[kind], marked);
        return {
          ok: true,
          cached: true,
          stale: true,
          warning: e.message,
          warnings: e.warnings || [],
          data: marked,
        };
      }
      // 带上各数据源的失败原因：否则前端只能看到一句「数据源不可用」，无从排查
      return { ok: false, error: e.message || '榜单生成失败', warnings: e.warnings || [], data: null };
    } finally {
      refreshing = null;
    }
  })();
  refreshing = { kind, promise };
  return promise;
}

function restore() {
  for (const k of ['week', 'all', 'zh']) {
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
  for (const k of ['week', 'all', 'zh']) {
    const d = cache[k] || readJson(FILES[k], null);
    out[k] = d ? { at: d.at, count: (d.items || []).length } : { at: null, count: 0 };
  }
  return out;
}

/** 读取前再过滤一遍：缓存一天一更，规则更新后不能等次日刷新才生效 */
function sanitizeBundle(data) {
  if (!data || !Array.isArray(data.items)) return data;
  const kept = data.items.filter((it) => !moderation.repoBlocked(it));
  if (kept.length === data.items.length) return data;
  return { ...data, items: kept };
}

async function getFiltered(type) {
  const r = await get(type);
  if (r && r.data) r.data = sanitizeBundle(r.data);
  return r;
}

module.exports = {
  get: getFiltered,
  refresh,
  restore,
  status,
  currentWeek,
  looksZhRepo,
  hasZhTopic,
  ghApi,
  isApiSearchPayload,
  buildMirrorCandidates,
  resetGhApiMirrorState,
};
