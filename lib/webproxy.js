'use strict';

/**
 * 网页访问代理：把 GitHub 页面抓回来在本站域名下渲染。
 * - 优先服务端直连（若运行环境能访问 github.com）
 * - 否则经「支持网页代理」的镜像转发
 * - 去掉脚本与安全限制头，保留样式与图片，链接改写到本站路由
 */

const { request } = require('./net');
const moderation = require('./moderation');
const engine = require('./engine');
const { validateProxyResponse } = require('./response-validation');

const cache = new Map();
const TTL = 4 * 60 * 1000;

function cacheGet(k) {
  const v = cache.get(k);
  if (v && Date.now() - v.at < TTL) return v.value;
  if (v) cache.delete(k);
  return null;
}
function cacheSet(k, v) {
  cache.set(k, { at: Date.now(), value: v });
  if (cache.size > 120) for (const key of [...cache.keys()].slice(0, 40)) cache.delete(key);
}

/** 允许访问的 GitHub 页面域名 */
const ALLOW_HOSTS = new Set(['github.com', 'www.github.com', 'gist.github.com']);

function normalizeTarget(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw.replace(/^\/+/, '');
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!ALLOW_HOSTS.has(host)) return null;
  return 'https://github.com' + u.pathname + (u.search || '');
}

function webMirrors() {
  return engine.state.hosts
    .filter((h) => h.webOk && (h.status === 'fast' || h.status === 'ok' || h.status === 'slow'))
    .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0));
}

async function fetchPage(target) {
  let lastError = '';
  // 1) 服务端直连（许多部署环境可直连 GitHub）
  const direct = await request(target, { maxBytes: 3.2 * 1024 * 1024, keepBody: 3.2 * 1024 * 1024, timeoutMs: 8000 });
  const directVerdict = validateProxyResponse(direct, target);
  if (directVerdict.ok && directVerdict.kind === 'html') {
    return { html: directVerdict.body, via: 'direct', mirror: '' };
  }
  if (!directVerdict.ok) lastError = directVerdict.error || '';

  // 2) 经支持网页代理的镜像
  for (const h of webMirrors()) {
    const r = await request(h.baseUrl.replace(/\/+$/, '') + '/' + target, {
      maxBytes: 3.2 * 1024 * 1024,
      keepBody: 3.2 * 1024 * 1024,
      timeoutMs: 15000,
    });
    const verdict = validateProxyResponse(r, target);
    if (verdict.ok && verdict.kind === 'html') {
      return { html: verdict.body, via: h.host, mirror: h.host };
    }
    if (!verdict.ok) lastError = verdict.error || '';
  }
  throw new Error('暂无可用网页代理，请稍后重试' + (lastError ? `（${lastError}）` : ''));
}

function rewrite(html, mirrorHost) {
  let out = html;

  // 去掉脚本、内联事件处理器、预加载提示、manifest 与限制性 meta
  //
  // 剥离必须比「标准闭合写法」更宽：镜像站返回的 HTML 常见三种变形，
  // 只处理第一种会在页面里留下 <script> 元素，浏览器仍会去加载它，
  // 随后被代理页的 CSP（default-src 'none'）拦下，控制台刷出成片的
  // “Loading the script '<URL>' violates ... default-src 'none'”。
  //   1. 正常闭合              <script src="x.js"></script>
  //   2. 闭合标签带空白        <script src="x.js"></script >
  //   3. 自闭合 / 正文被截断   <script src="x.js"/>、<script src="x.js">
  // 属性段允许引号内出现 '>'，避免 <script data-x="a>b"> 这类写法漏网
  const ATTRS = '(?:(?:"[^"]*"|\'[^\']*\'|[^>"\'])*)';
  out = out.replace(new RegExp('<script\\b' + ATTRS + '>[\\s\\S]*?<\\/script\\s*>', 'gi'), ''); // 1 + 2
  out = out.replace(new RegExp('<script\\b' + ATTRS + '\\/?>', 'gi'), ''); // 3：无闭合标签的残留开标签
  out = out.replace(/<\/script\s*>/gi, ''); // 孤立闭合标签
  // 内联事件处理器在 CSP 下必然被拦，留着只会产生噪音与「点了没反应」的假按钮
  out = out.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  out = out.replace(
    /<link[^>]+rel=["']?(?:preload|prefetch|modulepreload|dns-prefetch|preconnect|manifest)["']?[^>]*>/gi,
    ''
  );
  out = out.replace(
    /<meta[^>]+http-equiv=["']?(?:content-security-policy|x-frame-options)["']?[^>]*>/gi,
    ''
  );

  const proxyUrl = (u) => '/web?u=' + encodeURIComponent(u);

  /** 镜像自己改写过的链接 → 还原成 github.com 原址 */
  const unmirror = (s) => {
    if (!mirrorHost) return s;
    const esc = mirrorHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = s.match(new RegExp('^https?://' + esc + '/(https?://(?:www\\.)?github\\.com[^\\s]*)$', 'i'));
    return m ? m[1] : s;
  };

  /**
   * 页面导航链接：github.com 页面 → 本站 /web 代理路由。
   * 只用于 <a href> 与 <form action>，资源类属性不走这里。
   */
  const navUrl = (val) => {
    let s = unmirror(val.replace(/&amp;/g, '&'));
    if (/^https?:\/\/(www\.)?github\.com(\/|$)/i.test(s)) {
      return proxyUrl(s.replace(/^https?:\/\/www\./i, 'https://'));
    }
    if (/^\/(?!\/)/.test(s)) {
      if (/^\/(web|api|style\.css|app\.js)/.test(s)) return s;
      return proxyUrl('https://github.com' + s);
    }
    return null;
  };

  /**
   * 资源类 href/src（<link>、<img>、<script> 等）：补全为绝对 URL，由 CSP 的 https: 白名单加载。
   * 关键修复：资源若指向 /web?u=，该路由只返回 HTML，样式表/图片必然加载失败。
   */
  const assetUrl = (val) => {
    let s = unmirror(val.replace(/&amp;/g, '&'));
    s = s.replace(/^https?:\/\/www\.github\.com/i, 'https://github.com');
    if (/^\/\//.test(s)) return 'https:' + s;
    if (/^\/(?!\/)/.test(s)) return 'https://github.com' + s;
    return s;
  };

  // 1) <link> 标签整体先处理：其 href 是资源，不是导航
  out = out.replace(/<link\b[^>]*>/gi, (tag) =>
    tag.replace(/\bhref="([^"]*)"/i, (whole, val) => {
      if (!val || /^(#|data:|mailto:|javascript:|blob:|tel:)/i.test(val)) return whole;
      return `href="${assetUrl(val).replace(/&/g, '&amp;')}"`;
    })
  );

  // 2) <a href> 是导航：github.com 页面统一走 /web 代理
  out = out.replace(/<a\b[^>]*>/gi, (tag) =>
    tag.replace(/\bhref="([^"]*)"/i, (whole, val) => {
      if (!val || /^(#|data:|mailto:|javascript:|blob:|tel:)/i.test(val)) return whole;
      const v = navUrl(val);
      return v ? `href="${v.replace(/&/g, '&amp;')}"` : whole;
    })
  );

  // 3) 其余 src / poster / action 属性
  out = out.replace(/\b(src|poster|action)="([^"]*)"/gi, (whole, attr, val) => {
    if (!val) return whole;
    if (/^(#|data:|mailto:|javascript:|blob:|tel:)/i.test(val)) return whole;
    if (attr.toLowerCase() === 'action') {
      const v = navUrl(val);
      return v ? `action="${v.replace(/&/g, '&amp;')}"` : whole;
    }
    return `${attr}="${assetUrl(val).replace(/&/g, '&amp;')}"`;
  });

  // srcset 里的每个候选地址同样按资源处理，避免被 CSP 拦成相对路径
  out = out.replace(/srcset="([^"]*)"/gi, (whole, val) => {
    const mapped = val
      .split(',')
      .map((part) => {
        const bits = part.trim().split(/\s+/);
        if (!bits[0]) return part;
        bits[0] = assetUrl(bits[0]);
        return bits.join(' ');
      })
      .join(', ');
    return `srcset="${mapped.replace(/&/g, '&amp;')}"`;
  });

  // 内联样式与 <style> 里的相对 url()，补成 github.com 绝对地址
  out = out.replace(/url\((['"]?)(\/[^)'"]*)\1\)/gi, (whole, q, p) => {
    if (/^\/(web|api)\//.test(p)) return whole;
    return `url(${q}https://github.com${p}${q})`;
  });

  // 站内提示由前端工具栏承担，这里不再插入横幅，避免与页面自身样式冲突
  return out;
}

/** 从 github.com/owner/repo/... 取出仓库标识，用于内容审核 */
function repoFromUrl(u) {
  try {
    const url = new URL(u);
    const seg = url.pathname.split('/').filter(Boolean);
    if (seg.length >= 2) return { owner: seg[0], repo: seg[1].replace(/\.git$/, '') };
    if (seg.length === 1) return { owner: seg[0], repo: '' };
  } catch {
    /* 忽略解析失败 */
  }
  return { owner: '', repo: '' };
}

function blockedError(verdict) {
  const err = new Error(verdict.reason || '该内容不符合本站收录规范，已屏蔽');
  err.code = 'CONTENT_BLOCKED';
  err.category = verdict.category;
  return err;
}

async function render(input) {
  const target = normalizeTarget(input);
  if (!target) throw new Error('只支持 github.com 的页面地址');

  // 进入抓取前先按仓库标识审核，避免为违规内容发起请求
  const id = repoFromUrl(target);
  const pre = moderation.inspect({
    fullName: id.owner && id.repo ? id.owner + '/' + id.repo : '',
    owner: id.owner,
    name: id.repo,
    url: target,
  });
  if (pre.blocked) throw blockedError(pre);

  const hit = cacheGet(target);
  if (hit) return hit;

  const page = await fetchPage(target);

  // 抓取后用页面标题与描述二次审核，覆盖仓库名本身无异常但内容违规的情况
  const titleM = /<title[^>]*>([\s\S]{0,200}?)<\/title>/i.exec(page.html || '');
  const descM = /<meta[^>]+name=["']description["'][^>]*content=["']([\s\S]{0,300}?)["']/i.exec(page.html || '');
  const post = moderation.inspect({
    fullName: id.owner && id.repo ? id.owner + '/' + id.repo : '',
    description: [titleM ? titleM[1] : '', descM ? descM[1] : ''].join(' '),
  });
  if (post.blocked) throw blockedError(post);

  const html = rewrite(page.html, page.mirror);
  const result = { html, via: page.via, target };
  cacheSet(target, result);
  return result;
}

module.exports = { render, normalizeTarget, webMirrors, rewrite };
