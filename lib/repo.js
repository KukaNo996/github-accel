'use strict';

/**
 * 仓库浏览代理：通过当前最健康的镜像调用 GitHub 接口 / 读取 raw 文件，
 * 让用户在 github.com 直连不通时也能浏览仓库结构与源码。
 */

const { request } = require('./net');
const moderation = require('./moderation');
const engine = require('./engine');
const http = require('http');
const https = require('https');

const cache = new Map();
const TTL = 10 * 60 * 1000;

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  if (hit) cache.delete(key);
  return null;
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) {
    const oldest = [...cache.keys()].slice(0, 60);
    for (const k of oldest) cache.delete(k);
  }
}

/** 取当前可用的镜像前缀（按速度排序） */
function proxies(n = 3) {
  return engine.state.hosts
    .filter((h) => h.status === 'fast' || h.status === 'ok')
    .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
    .slice(0, n)
    .map((h) => h.baseUrl);
}

async function viaProxy(targetUrl, opts) {
  const list = proxies();
  if (!list.length) throw new Error('暂无可用镜像，请稍后重试');
  let lastErr = '';
  for (const p of list) {
    const r = await request(p + targetUrl, opts);
    if (r.ok && r.body) return r;
    lastErr = r.error || `HTTP ${r.code}`;
  }
  throw new Error(`镜像请求失败：${lastErr}`);
}

function parseRepo(input) {
  const s = String(input || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const name = parts[1];
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,80}$/.test(name)) return null;
  return { owner, name, full: `${owner}/${name}` };
}

async function getRepoMeta(full) {
  const key = `meta:${full}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const r = await viaProxy(`https://api.github.com/repos/${full}`, {
    maxBytes: 200 * 1024,
    keepBody: 200 * 1024,
    timeoutMs: 15000,
    headers: { Accept: 'application/vnd.github+json' },
  });

  let j;
  try {
    j = JSON.parse(r.body);
  } catch {
    throw new Error('仓库信息解析失败');
  }
  if (j && j.message) throw new Error(j.message === 'Not Found' ? '仓库不存在或为私有' : j.message);

  const meta = {
    full: j.full_name,
    name: j.name,
    owner: j.owner && j.owner.login,
    description: j.description || '',
    branch: j.default_branch || 'main',
    stars: j.stargazers_count || 0,
    forks: j.forks_count || 0,
    issues: j.open_issues_count || 0,
    language: j.language || '',
    license: (j.license && j.license.spdx_id) || '',
    sizeKb: j.size || 0,
    updatedAt: j.pushed_at || j.updated_at,
    topics: Array.isArray(j.topics) ? j.topics : [],
  };

  // 命中审核规则时不入库缓存，直接拒绝，避免被反复读取
  const verdict = moderation.inspect({
    fullName: meta.full,
    name: meta.name,
    owner: meta.owner,
    description: meta.description,
    topics: meta.topics,
  });
  if (verdict.blocked) {
    const err = new Error('该仓库内容不符合本站收录规范，已屏蔽');
    err.code = 'CONTENT_BLOCKED';
    err.category = verdict.category;
    throw err;
  }

  cacheSet(key, meta);
  return meta;
}

async function getTree(full, branch) {
  const key = `tree:${full}@${branch}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const r = await viaProxy(`https://api.github.com/repos/${full}/git/trees/${encodeURIComponent(branch)}?recursive=1`, {
    maxBytes: 900 * 1024,
    keepBody: 900 * 1024,
    timeoutMs: 18000,
    headers: { Accept: 'application/vnd.github+json' },
  });

  let j;
  try {
    j = JSON.parse(r.body);
  } catch {
    throw new Error('仓库目录解析失败');
  }
  if (j && j.message) throw new Error(j.message);

  const files = (j.tree || [])
    .filter((t) => t.type === 'blob')
    .map((t) => ({ path: t.path, size: t.size || 0 }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const result = { files, truncated: Boolean(j.truncated), total: files.length };
  cacheSet(key, result);
  return result;
}

async function getFile(full, branch, path) {  const key = `file:${full}@${branch}:${path}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const rawUrl = `https://raw.githubusercontent.com/${full}/${encodeURIComponent(branch)}/${path
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;

  const r = await viaProxy(rawUrl, { maxBytes: 512 * 1024, keepBody: 512 * 1024, timeoutMs: 15000 });
  if (!r.ok && r.bytes === 0) throw new Error('文件读取失败');

  const value = { text: r.body || '', truncated: Boolean(r.truncated), bytes: r.bytes || 0 };
  cacheSet(key, value);
  return value;
}

/* ------------------------- 文件下载（流式） ------------------------- */

const DL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 打开上游响应并跟随重定向，保留流以便直接 pipe 给客户端 */
function openStream(urlStr, redirects = 3, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = new URL(urlStr);
    } catch {
      return reject(new Error('下载地址无效'));
    }
    const mod = p.protocol === 'https:' ? https : http;
    const req = mod.get(
      {
        hostname: p.hostname,
        port: p.port || (p.protocol === 'https:' ? 443 : 80),
        path: p.pathname + p.search,
        headers: { 'User-Agent': DL_UA, Accept: '*/*', 'Accept-Encoding': 'identity' },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (r) => {
        const code = r.statusCode || 0;
        if (code >= 300 && code < 400 && r.headers.location && redirects > 0) {
          r.resume();
          return openStream(new URL(r.headers.location, urlStr).toString(), redirects - 1).then(resolve, reject);
        }
        resolve({ req, res: r });
      }
    );
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
  });
}

/**
 * 流式下载 raw 文件：直连优先，失败后按健康度尝试镜像。
 * 响应头强制 attachment，避免浏览器把文本文件直接展示。
 */
async function downloadFile(full, branch, path, res) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const target = `https://raw.githubusercontent.com/${full}/${encodeURIComponent(branch || 'main')}/${encoded}`;
  const candidates = [target, ...proxies(3).map((p) => p + target)];
  const name = path.split('/').pop() || 'download';
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const expectHtml = /\.html?$/i.test(path);
  let lastErr = '';

  for (const url of candidates) {
    let up;
    try {
      up = await openStream(url);
    } catch (e) {
      lastErr = e.message || '连接失败';
      continue;
    }

    const code = up.res.statusCode || 0;
    const ctype = String(up.res.headers['content-type'] || '');
    // 镜像不可用时常见返回 200 + HTML 错误页，需要识别并换下一个
    const declaredLen = up.res.headers['content-length'];
    if (code !== 200 || (!expectHtml && /^text\/html/i.test(ctype)) || declaredLen === '0') {
      up.res.resume();
      up.req.destroy();
      if (code !== 200) lastErr = `HTTP ${code}`;
      else if (declaredLen === '0') lastErr = 'HTTP 200 响应正文为空';
      else lastErr = 'HTTP 200 镜像返回了 HTML 错误页面';
      continue;
    }

    res.writeHead(200, {
      'Content-Type': ctype || 'application/octet-stream',
      ...(up.res.headers['content-length'] ? { 'Content-Length': up.res.headers['content-length'] } : {}),
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store',
      'X-Download-Via': url === target ? 'direct' : 'mirror',
    });

    up.res.pipe(res);
    await new Promise((resolve, reject) => {
      up.res.on('end', resolve);
      up.res.on('error', reject);
      res.on('close', () => {
        if (!res.writableEnded) up.req.destroy();
        resolve();
      });
    });
    return;
  }

  throw new Error('文件下载失败：' + (lastErr || '无可用镜像'));
}

/** 仓库 Releases 列表（含各附件直链），用于生成加速地址 */async function getReleases(full, limit = 8) {
  const key = `rel:${full}:${limit}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const r = await viaProxy(`https://api.github.com/repos/${full}/releases?per_page=${limit}`, {
    maxBytes: 900 * 1024,
    keepBody: 900 * 1024,
    timeoutMs: 15000,
    headers: { Accept: 'application/vnd.github+json' },
  });

  let j;
  try {
    j = JSON.parse(r.body);
  } catch {
    throw new Error('Releases 解析失败');
  }
  if (j && j.message) throw new Error(j.message === 'Not Found' ? '仓库不存在或没有 Releases' : j.message);

  const list = (Array.isArray(j) ? j : []).slice(0, limit).map((rel) => ({
    tag: rel.tag_name,
    name: rel.name || rel.tag_name,
    publishedAt: rel.published_at,
    prerelease: Boolean(rel.prerelease),
    assets: (rel.assets || []).map((a) => ({
      name: a.name,
      size: a.size || 0,
      downloads: a.download_count || 0,
      url: a.browser_download_url,
    })),
  }));

  cacheSet(key, list);
  return list;
}

module.exports = { parseRepo, getRepoMeta, getTree, getFile, downloadFile, openStream, getReleases, proxies };
