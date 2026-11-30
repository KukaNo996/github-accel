'use strict';

/**
 * 镜像发现：抓取公开清单 / 发布页 / GitHub 仓库，提取候选域名，再逐个实测。
 * 只有通过内容校验的候选才会被收录——清单说什么不算，能下载才算。
 */

const { request, pool } = require('./net');
const { CRAWL_SOURCES, EXCLUDE_HOSTS } = require('./catalog');
const { quickCheck } = require('./checks');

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

/** 通过镜像调用 GitHub 搜索接口，找近期活跃的镜像清单仓库，再读其 README */
async function searchRepos(prefixes) {
  const queries = [
    'ghproxy+in:name,description',
    'github+proxy+in:name',
    'github+accelerate+in:description',
    'github+mirror+in:description',
    'gh-proxy+in:name',
  ];

  const repos = new Set();
  for (const q of queries) {
    const apiUrl = `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=8`;
    for (const p of prefixes) {
      const r = await request(p + apiUrl, { maxBytes: 400 * 1024, keepBody: 400 * 1024, timeoutMs: 14000 });
      if (!r.ok) continue;
      try {
        const j = JSON.parse(r.body);
        for (const it of j.items || []) {
          if (it && it.full_name) repos.add(it.full_name);
        }
        break;
      } catch {
        /* 非 JSON，换个前缀 */
      }
    }
  }

  const list = [...repos].slice(0, 14);
  const hosts = new Set();

  await pool(list, 4, async (full) => {
    for (const name of ['README.md', 'readme.md', 'README.MD']) {
      for (const p of prefixes) {
        const r = await request(`${p}https://raw.githubusercontent.com/${full}/HEAD/${name}`, {
          maxBytes: 300 * 1024,
          keepBody: 300 * 1024,
          timeoutMs: 12000,
        });
        if (r.ok && r.body && r.body.length > 200) {
          const { all, strong } = extractHosts(r.body);
          // 强特征优先；清单类 README 的全部域名次之
          for (const h of strong) hosts.add(h);
          for (const h of all) if (score(h) >= 4) hosts.add(h);
          return true;
        }
      }
    }
    return false;
  });

  return { ok: list.length > 0, hosts: [...hosts], repos: list.length };
}

/** 抓取所有公开来源 */
async function discover(knownHosts = new Set(), proxies = []) {
  const prefixes = proxies
    .filter((p) => /^https:\/\/[a-z0-9.-]+\/?$/i.test(p))
    .slice(0, 3)
    .map((p) => p.replace(/\/+$/, '') + '/');

  const sources = [];
  const candidates = new Set();

  const results = await pool(CRAWL_SOURCES, 3, async (src) => {
    if (src.search) {
      const found = await searchRepos(prefixes);
      return { src, ok: found.ok, hosts: found.hosts, extra: found.repos ? `${found.repos} 个仓库` : '' };
    }
    const urls = src.url ? [src.url] : prefixes.map((p) => p + src.raw);
    for (const u of urls) {
      const r = await request(u, { maxBytes: 400 * 1024, timeoutMs: 13000, keepBody: 400 * 1024 });
      if (r.ok && r.body && r.body.length > 200) {
        const { all, strong } = extractHosts(r.body);
        return { src, ok: true, hosts: src.trust === 'list' ? all : strong };
      }
    }
    return { src, ok: false, hosts: [] };
  });

  for (const r of results) {
    const ok = Boolean(r && r.ok);
    sources.push({
      id: r && r.src ? r.src.id : 'unknown',
      label: r && r.src ? r.src.label : '未知来源',
      ok,
      found: ok ? r.hosts.length : 0,
      extra: (r && r.extra) || '',
    });
    if (ok) for (const h of r.hosts) if (!knownHosts.has(h)) candidates.add(h);
  }

  const ranked = [...candidates].sort((a, b) => score(b) - score(a)).slice(0, 30);
  return { candidates: ranked, sources };
}

/** 实测候选，返回通过校验的镜像 */
async function verifyCandidates(candidates) {
  const passed = [];
  await pool(candidates, 4, async (host) => {
    const res = await quickCheck(host);
    if (res.ok) {
      passed.push({
        host,
        name: prettyName(host),
        baseUrl: `https://${host}/`,
        kind: 'download',
        source: 'discovered',
        latencyMs: res.latencyMs,
        httpCode: res.httpCode,
      });
    }
    return res;
  });
  return passed;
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
  normalizeHost,
  prettyName,
  searchRepos,
  nodesFromPortal,
};
