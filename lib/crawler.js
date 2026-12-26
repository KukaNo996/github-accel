'use strict';

/**
 * 镜像发现：抓取公开清单 / 发布页 / GitHub 仓库，提取候选域名，再逐个实测。
 * 只有通过内容校验的候选才会被收录——清单说什么不算，能下载才算。
 */

const { request, pool } = require('./net');
const { CRAWL_SOURCES, EXCLUDE_HOSTS } = require('./catalog');
const { quickCheck } = require('./checks');
const appdb = require('./appdb');

const HOST_RE = /https?:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)/gi;
const STRONG_RE =
  /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})\/https?:\/\/(?:github\.com|raw\.githubusercontent\.com|codeload\.github\.com|gist\.github\.com)/gi;

const BAD_SUFFIX = ['.png', '.jpg', '.svg', '.gif', '.ico', '.css', '.js', '.woff', '.woff2', '.exe', '.zip', '.tar', '.gz', '.md', '.json', '.xml', '.txt'];
const BAD_TLDS = ['gov', 'edu', 'mil'];
const BAD_WORDS = [
  'google', 'youtube', 'twitter', 'facebook', 'bing', 'baidu', 'weibo', 'npmjs', 'pypi',
  'maven', 'gradle', 'unpkg', 'bootstrapcdn', 'fontawesome', 'wikipedia', 'stackoverflow',
  'csdn', 'juejin', 'zhihu', 'cloudflareinsights', 'googletagmanager', 'googlesyndication',
  'schema.org', 'w3.org', 'skyimg', 'helloimg', 'umami', 'alicdn', 'docker', 'registry',
  'aliyuncs', 'workers.dev', 'maocdn', 'your-worker', 'githubassets', 'googleapis',
];

const PROXY_HINTS = ['ghproxy', 'gh-proxy', 'ghfast', 'ghp', 'gitmirror', 'mirror', 'proxy', 'gh.', 'hub.', 'cdn.', 'ghps'];

const DEFAULT_REJECT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_CANDIDATES = 30;

/** 真实镜像常见的命名特征（仓库 README 里常只写根地址，没有拼接示例） */
function isLikelyMirrorHost(host) {
  if (score(host) >= 4) return true;
  if (/^(?:github|gh|ghp|hub)[.-]/i.test(host)) return true;
  if (/^(?:proxy|mirror|cdn)[.-]/i.test(host)) return true;
  if (/(?:ghproxy|gh-proxy|gitproxy|github)(?:[.-]|$)/i.test(host)) return true;
  return false;
}

function rejectedRecord(rejected, host) {
  if (!rejected || typeof rejected !== 'object') return null;
  const rec = rejected[host];
  if (!rec) return null;
  if (typeof rec === 'number') return { at: rec, fails: 1 };
  return {
    at: typeof rec.at === 'number' ? rec.at : new Date(rec.at || 0).getTime() || 0,
    fails: Math.max(1, Number(rec.fails) || 1),
  };
}

function isRejectedWithin(rejected, host, now, cooldownMs = DEFAULT_REJECT_COOLDOWN_MS) {
  const rec = rejectedRecord(rejected, host);
  if (!rec || !rec.at) return false;
  return now - rec.at < cooldownMs;
}

function normalizeHost(raw) {
  let h = String(raw || '').toLowerCase().trim();
  h = h.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!h || h.includes('@')) return '';
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return '';
  if (h.length > 60 || h.split('.').length < 2) return '';
  if (EXCLUDE_HOSTS.has(h)) return '';
  if (BAD_SUFFIX.some((s) => h.endsWith(s))) return '';
  if (BAD_TLDS.includes(h.split('.').pop())) return '';
  if (BAD_WORDS.some((w) => h.includes(w))) return '';
  return h;
}

function score(host) {
  let s = 0;
  for (const w of PROXY_HINTS) if (host.includes(w)) s += w.length > 5 ? 3 : 2;
  if (/^\d/.test(host)) s -= 2;
  return s;
}

function prettyName(host) {
  const core = host.split('.').slice(0, -1).join('.');
  const parts = core.split('.').pop() || core;
  return (
    parts
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .slice(0, 22) || host
  );
}

/** 从文本中提取候选域名，区分「强特征」与「全部」 */
function extractHosts(text) {
  const strong = new Set();
  const all = new Set();

  STRONG_RE.lastIndex = 0;
  let m;
  while ((m = STRONG_RE.exec(text))) {
    const h = normalizeHost(m[1]);
    if (h) {
      strong.add(h);
      all.add(h);
    }
  }

  HOST_RE.lastIndex = 0;
  while ((m = HOST_RE.exec(text))) {
    const h = normalizeHost(m[1]);
    if (h) all.add(h);
  }

  return { all: [...all], strong: [...strong] };
}

function isRateLimitResponse(r) {
  if (!r) return false;
  if (r.code !== 403 && r.code !== 429) return false;
  if (r.code === 429) return true;
  let msg = '';
  try {
    const j = JSON.parse(r.body || '');
    msg = (j && j.message) || '';
  } catch {
    msg = String(r.body || '').slice(0, 200);
  }
  return /rate limit|secondary rate|abuse detection/i.test(msg);
}

function apiHeaders(target, token) {
  const h = { Accept: 'application/vnd.github+json' };
  // 令牌只发给 GitHub 直连；经第三方镜像转发时不携带，避免泄漏
  if (token && target === '') h.Authorization = `Bearer ${token}`;
  return h;
}

/**
 * 按仓库搜索挖节点清单。
 *
 * 参数选择都踩过坑，改动前先看理由：
 *  1. 只用 sort=updated，不用 sort=stars。宽泛查询（如 github+mirror）按 star 排序时
 *     头部全是 git/chromium/postgres 这类名字里带 mirror 的大仓库——实测 24 个仓库只挖到 2 个节点，
 *     等于白跑；按更新时间排序更容易命中「最近还在维护清单」的那批。
 *  2. 查询要精准而不是求多。未认证的搜索接口只有 10 次/分钟，
 *     与本周榜(3)/中文榜(3)/总榜(5)共用配额，因此这里固定 6 个查询、每个只打一遍排序。
 *  3. per_page 拉到 20、仓库上限 24：单次查询成本不变，产出翻倍。
 *  4. README 没挖到内容时再补试 list.txt / nodes.txt / mirrors.json，
 *     不少清单仓库把节点放在独立文件里，README 只有几行介绍。
 */
async function searchRepos(prefixes, opts = {}) {
  const req = typeof opts.request === 'function' ? opts.request : request;
  const budgetMs = Number.isFinite(opts.budgetMs) ? Math.max(1000, opts.budgetMs) : 120000;
  const deadline = Date.now() + budgetMs;
  const token = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  const queries = [
    'ghproxy+in:name,description', // 107 个结果，几乎全是对口仓库
    'gh-proxy+in:name', // 425 个
    'github+proxy+in:name', // 1460 个，含少量泛化项目，靠后面的域名过滤兜底
    'github+accelerate+in:description', // 397 个，多为国内加速站
    'topic:gh-proxy', // 打过主题标记的仓库，精度最高
    'gh-proxy+list+in:readme', // 专门维护节点清单的仓库
  ];
  const EXTRA_FILES = ['list.txt', 'nodes.txt', 'mirrors.json'];

  const repos = new Set();
  // 镜像前缀 + 直连兜底：没有可用镜像时也要能抓，否则整个源静默失效
  const targets = prefixes.length ? [...prefixes, ''] : [''];
  let rateLimited = false;
  for (const q of queries) {
    if (rateLimited || Date.now() >= deadline) break;
    const apiUrl = `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=20`;
    let got = false;
    for (const p of targets) {
      if (Date.now() >= deadline) break;
      const r = await req(p + apiUrl, {
        maxBytes: 900 * 1024,
        keepBody: 900 * 1024,
        timeoutMs: 16000,
        headers: apiHeaders(p, token),
      });
      if (!r || !r.ok) {
        // 只有确实遇到 GitHub 限流才停止后续查询；
        // 镜像自身返回的 403（拒绝代理 API 等）应继续尝试下一个前缀或直连。
        if (isRateLimitResponse(r)) {
          rateLimited = true;
          break;
        }
        continue;
      }
      let j = null;
      try {
        j = JSON.parse(r.body);
      } catch {
        j = null;
      }
      // 必须拿到带 items 数组的有效搜索响应；错误 JSON / 代理错误页不能当成成功
      if (!j || !Array.isArray(j.items)) continue;
      for (const it of j.items) {
        if (it && it.full_name) repos.add(it.full_name);
      }
      got = true;
      break;
    }
    if (rateLimited) break;
    if (!got && !repos.size) break; // 首个查询就完全不可用，后面的不必再试
  }

  const list = [...repos].slice(0, 24);
  const hosts = new Set();

  await pool(list, 4, async (full) => {
    if (Date.now() >= deadline) return;
    for (const name of ['README.md', 'readme.md', 'README.MD', ...EXTRA_FILES]) {
      if (Date.now() >= deadline) return;
      let got = false;
      for (const p of targets) {
        if (Date.now() >= deadline) break;
        const r = await req(`${p}https://raw.githubusercontent.com/${full}/HEAD/${name}`, {
          maxBytes: 300 * 1024,
          keepBody: 300 * 1024,
          timeoutMs: 12000,
        });
        if (r && r.ok && r.body && r.body.length > 200) {
          const { all, strong } = extractHosts(r.body);
          const before = hosts.size;
          // 强特征优先；清单类 README 的全部域名次之
          for (const h of strong) hosts.add(h);
          for (const h of all) if (isLikelyMirrorHost(h)) hosts.add(h);
          // 这个文件已挖到内容就换下一个仓库，不再盲试其余文件名
          got = hosts.size > before;
          if (got) break;
        }
      }
      if (got) break;
    }
  });

  return { ok: list.length > 0, hosts: [...hosts], repos: list.length, rateLimited };
}

/** 从结构化 JSON 清单里取「已标记可用」的节点（如 hiwiki 的 mirrors[]） */
function extractStructured(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  // 兼容 mirrors 为对象数组或纯字符串数组两种形态
  const mirrors = (j && j.mirrors) || (Array.isArray(j) ? j : null);
  if (!Array.isArray(mirrors)) return null;

  const out = [];
  for (const m of mirrors) {
    if (typeof m === 'string') {
      const h = normalizeHost(m);
      if (h) out.push(h);
      continue;
    }
    if (!m || typeof m !== 'object') continue;
    // 清单若带状态，跳过明确失效的条目，省掉无谓的实测请求
    const st = m.status == null ? '' : String(m.status).trim().toLowerCase();
    if (st && st !== 'ok') continue;
    const raw = m.base || m.url || m.host || m.hostname || m.domain || m.label || '';
    const h = normalizeHost(raw);
    if (h) out.push(h);
  }
  return out;
}

/**
 * 从导航页里挑出「域名本身带 GitHub 加速语义」的条目。
 * 导航站常把学术镜像、npm/Docker 镜像、搜索引擎与 GitHub 加速混排。
 * 这里必须用精确前缀匹配，不能用泛化的 mirror/proxy——
 * 否则 npmmirror.com、mirrors.sustech.edu.cn、proxy.vvvv.ee 都会被误收，
 * 既浪费实测请求，也会把真正的候选挤出配额。
 */
const PROXY_NAME_RE =
  /(^|\.)(ghproxy|gh-proxy|ghfast|gitclone|githubfast|githubraw|hubp|7ed)\.|^ghp\.|^gh\.|^github\.akams\./i;

function pickProxyLike(hosts) {
  return hosts.filter((h) => PROXY_NAME_RE.test(h));
}

/**
 * 按源轮流分配候选名额。
 *
 * 为什么不直接「混排后取前 N」：单个大源（如 hiwiki 一次 60+ 条）
 * 会占满全部名额，其他源哪怕只有 1~2 个真实节点也永远轮不到实测，
 * 表现为「源都抓到了，但新增恒为 0」。轮流取保证每个源都有机会。
 *
 * 失败过的候选在冷却期内不再重复占用名额；冷却到期后也会排在从未实测过的
 * 新候选之后。否则固定按分数排序会让同一批失效域名每轮都被重新实测，
 * 真正的新节点永远排不进前 30。
 */
function distributeCandidates(groups, max = DEFAULT_MAX_CANDIDATES, opts = {}) {
  const rejected = opts.rejected || null;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const cooldownMs = Number.isFinite(opts.rejectCooldownMs)
    ? Math.max(0, opts.rejectCooldownMs)
    : DEFAULT_REJECT_COOLDOWN_MS;
  const failCount = (h) => {
    const rec = rejectedRecord(rejected, h);
    return rec ? rec.fails : 0;
  };
  const rank = (h) => score(h) - Math.min(failCount(h), 5) * 4;

  const ranked = [];
  const taken = new Set();
  const queues = groups.map((g) =>
    [...new Set(g)]
      .filter((h) => !isRejectedWithin(rejected, h, now, cooldownMs))
      .sort((a, b) => {
        // 从未实测失败过的新候选永远优先于冷却到期后重新回池的旧失败候选
        const fa = failCount(a) ? 1 : 0;
        const fb = failCount(b) ? 1 : 0;
        if (fa !== fb) return fa - fb;
        return rank(b) - rank(a) || score(b) - score(a);
      })
  );
  let cursor = 0;
  while (ranked.length < max) {
    let progressed = false;
    for (const q of queues) {
      if (ranked.length >= max) break;
      if (cursor < q.length) {
        const h = q[cursor];
        if (!taken.has(h)) {
          taken.add(h);
          ranked.push(h);
        }
        progressed = true;
      }
    }
    if (!progressed) break;
    cursor += 1;
  }
  return ranked;
}

/** 抓取所有公开来源 */
async function discover(knownHosts = new Set(), proxies = [], opts = {}) {
  const req = typeof opts.request === 'function' ? opts.request : request;
  const prefixes = (proxies || [])
    .filter((p) => /^https:\/\/[a-z0-9.-]+\/?$/i.test(p))
    .slice(0, 3)
    .map((p) => p.replace(/\/+$/, '') + '/');

  // 末尾补一个空前缀表示直连：没有可用镜像时（冷启动、节点全挂）
  // 若只用 prefixes，raw 型来源会一个请求都发不出去并静默判定为失败。
  const targets = prefixes.length ? [...prefixes, ''] : [''];

  const sources = [];
  const perSource = [];

  // 已知域名统一小写并归一化，避免历史数据大小写/空白差异导致重复收录
  const known = new Set();
  for (const raw of knownHosts || []) {
    const key = String(raw || '').trim().toLowerCase();
    if (!key) continue;
    known.add(key);
    const norm = normalizeHost(key);
    if (norm) known.add(norm);
  }

  // 数据源以后台当前生效的配置为准，未配置时回退内置清单
  const activeSources = opts.activeSources || (await appdb.activeSources());

  const results = await pool(activeSources, 3, async (src) => {
    if (src.search) {
      const found = await searchRepos(prefixes, {
        ...(opts.searchOpts || {}),
        request: req,
        budgetMs: opts.searchBudgetMs,
      });
      return { src, ok: found.ok, hosts: found.hosts, extra: found.repos ? `${found.repos} 个仓库` : '' };
    }
    // 页面/JSON 来源优先直连；直连失败时再借健康镜像转发（镜像支持任意 URL 前缀代理）
    const urls = src.url
      ? [src.url, ...prefixes.map((p) => p + src.url)]
      : targets.map((p) => p + (src.raw || ''));
    for (const u of urls) {
      const r = await req(u, { maxBytes: 400 * 1024, timeoutMs: 13000, keepBody: 400 * 1024 });
      if (r && r.ok && r.body && r.body.length > 200) {
        // 结构化清单优先：能拿到 status/latency，避免把下线节点算进候选
        if (src.format === 'hiwiki') {
          const struct = extractStructured(r.body);
          if (struct && struct.length) return { src, ok: true, hosts: struct };
        }
        const { all, strong } = extractHosts(r.body);
        if (src.trust === 'list') return { src, ok: true, hosts: all };
        if (src.trust === 'proxy') return { src, ok: true, hosts: pickProxyLike(all) };
        return { src, ok: true, hosts: strong };
      }
    }
    return { src, ok: false, hosts: [] };
  });

  for (const r of results) {
    const ok = Boolean(r && r.ok);
    const fresh = ok
      ? [...new Set(r.hosts.map((h) => normalizeHost(h) || String(h || '').trim().toLowerCase()))].filter(
          (h) => h && !known.has(h)
        )
      : [];
    sources.push({
      id: r && r.src ? r.src.id : 'unknown',
      label: r && r.src ? r.src.label : '未知来源',
      ok,
      found: fresh.length,
      extra: (r && r.extra) || '',
    });
    if (fresh.length) perSource.push({ hosts: fresh });
  }

  // 按源轮流取候选，而不是全局混排后截断。
  // 原先的做法在单个大源（如 hiwiki 一次 60+ 条）存在时，
  // 会把其他源的真实节点全部挤出前 30，等于白抓。
  const ranked = distributeCandidates(
    perSource.map((s) => s.hosts),
    Number.isFinite(opts.max) ? opts.max : DEFAULT_MAX_CANDIDATES,
    {
      rejected: opts.rejected,
      now: opts.now,
      rejectCooldownMs: opts.rejectCooldownMs,
    }
  );

  return { candidates: ranked, sources };
}

/** 实测候选，返回通过校验的镜像 */
async function verifyCandidates(candidates, opts = {}) {
  const check = typeof opts.check === 'function' ? opts.check : quickCheck;
  const passedByHost = new Map();
  await pool(candidates, Math.max(1, Number(opts.concurrency) || 4), async (host) => {
    const res = await check(host);
    if (res && res.ok) {
      const checkedAt = new Date().toISOString();
      const kind = res.kind || 'download';
      passedByHost.set(host, {
        host,
        name: prettyName(host),
        baseUrl: `https://${host}/`,
        kind,
        source: 'discovered',
        status: res.status || 'ok',
        // 保留轻量实测已确认的结果，收录瞬间即有可用状态，不会挂在 pending
        latencyMs: res.latencyMs || 0,
        httpCode: res.httpCode || 0,
        webOk: kind === 'web' || kind === 'both',
        checks: 1,
        okChecks: 1,
        lastCheckedAt: checkedAt,
        lastOkAt: checkedAt,
      });
    }
    return res;
  });
  // 按候选顺序返回，输出稳定，便于日志与测试断言
  return candidates.map((h) => passedByHost.get(h)).filter(Boolean);
}

/**
 * 从「工具站」里挖节点：
 * 工具站首页常把可用节点列出来，或提供一个列表接口。
 * 这里把页面正文 + 常见接口里的域名抽出来，再逐个实测。
 */
const NODE_ENDPOINTS = ['/nodes.json', '/list.json', '/config.json', '/api/nodes', '/api/list', '/nodes'];

async function nodesFromPortal(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return [];
  const selfHost = normalizeHost(base);
  const found = new Set();

  const collect = (text) => {
    if (!text || text.length < 40) return;
    const { all, strong } = extractHosts(text);
    for (const h of strong) if (h !== selfHost) found.add(h);
    for (const h of all) if (h !== selfHost && score(h) >= 2) found.add(h);
  };

  // 1) 首页正文
  const page = await request(base + '/', { maxBytes: 600 * 1024, keepBody: 600 * 1024, timeoutMs: 14000 });
  if (page.ok) collect(page.body);

  // 2) 常见列表接口（失败就跳过，不影响主流程）
  for (const ep of NODE_ENDPOINTS) {
    const r = await request(base + ep, { maxBytes: 300 * 1024, keepBody: 300 * 1024, timeoutMs: 8000 });
    if (!r.ok) continue;
    const ctype = r.ctype || '';
    if (!/json|text|html/i.test(ctype)) continue;
    collect(r.body);
    if (found.size > 24) break;
  }

  const candidates = [...found].slice(0, 15);
  if (!candidates.length) return [];

  const passed = [];
  await pool(candidates, 3, async (host) => {
    const res = await quickCheck(host);
    if (res.ok) {
      passed.push({ host, kind: res.kind || 'download', latencyMs: res.latencyMs });
    }
  });
  return passed;
}

module.exports = {
  discover,
  verifyCandidates,
  extractHosts,
  extractStructured,
  pickProxyLike,
  distributeCandidates,
  normalizeHost,
  prettyName,
  isLikelyMirrorHost,
  searchRepos,
  nodesFromPortal,
};
