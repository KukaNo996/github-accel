'use strict';

/**
 * 代理响应校验。
 *
 * 历史逻辑只接受「Content-Type 含 html 且正文超过 5000 字节」，于是 GitHub
 * Smart HTTP（git info/refs 等）、JSON、纯文本和较短的合法页面即使返回 200
 * 也会被判失败，并被拼成 “HTTP 200” 记录到熔断状态里。这里改为按响应类型
 * 分别校验：
 *   - HTML：拦截错误页 / 劫持页 / 验证页 / 空页面
 *   - git Smart HTTP：校验 pkt-line 广告或非 HTML 响应
 *   - JSON：必须是可解析 JSON，且不是纯错误对象
 *   - 纯文本：非空、非错误文本
 * 失败时返回具体原因，禁止把成功状态码 200 直接当作错误文案。
 */

const ERROR_TITLE_RE =
  /(?:\b(?:400|401|403|404|405|408|409|410|429|500|502|503|504)\b|bad gateway|service unavailable|gateway time-?out|internal server error|access denied|forbidden|not found|too many requests|rate limit|cloudflare|just a moment|attention required|domain (?:is|may be) for sale|buy this domain|parked|page not found|错误|失败|待售|不可用)/i;

const SHORT_ERROR_TITLE_RE =
  /^(?:error|出错|错误|访问出错|服务器错误|not found|forbidden)(?:\s|$|[!！:：])/i;

const STRONG_PAGE_ERROR_RE =
  /(?:cloudflare|just a moment\.\.\.|attention required!?\s*\|\s*cloudflare|cf-chl|challenge-platform|domain (?:is|may be) for sale|buy this domain|this domain (?:is|may be) parked|sedoparking|待售域名|域名待售)/i;

const PAGE_ERROR_TEXT_RE =
  /(?:bad gateway|service unavailable|gateway time-?out|internal server error|access denied|forbidden|not found|too many requests|rate limit exceeded|checking your browser|enable javascript and cookies|something went wrong|an error occurred|request failed|请求过于频繁|访问被拒绝|拒绝访问|页面不存在|网页无法打开|站点暂时不可用|服务器错误|出错了|访问失败)/i;

const ERROR_START_RE =
  /^(?:error\b|not found\b|404\b|403\b|forbidden\b|bad gateway\b|service unavailable\b|access denied\b|blocked\b|unauthorized\b|too many requests\b|rate limit\b|请求失败|访问失败|错误|出错了?)/i;

function fail(error) {
  return { ok: false, kind: 'error', error };
}

function parseMediaType(ctype) {
  return String(ctype || '')
    .split(';')[0]
    .trim()
    .toLowerCase()
    .replace(/^"|"$/g, '');
}

function truncate(s, n = 80) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function looksLikeHtml(body) {
  const head = String(body || '').slice(0, 2048);
  return (
    /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(head) ||
    /<(?:html|head|body|title)\b[^>]*>/i.test(head)
  );
}

function extractTitle(body) {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(String(body || ''));
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function visibleText(body) {
  return String(body || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGithubTarget(target) {
  try {
    const host = new URL(String(target || '')).hostname.toLowerCase();
    return host === 'github.com' || host === 'www.github.com' || host === 'gist.github.com';
  } catch {
    return false;
  }
}

function hasGithubMarker(body, target) {
  if (/github/i.test(body)) return true;
  try {
    const seg = new URL(String(target || '')).pathname.split('/').filter(Boolean);
    if (seg.length >= 2) {
      const lower = String(body || '').toLowerCase();
      const owner = seg[0].toLowerCase();
      const repo = seg[1].replace(/\.git$/i, '').toLowerCase();
      if (owner && repo && lower.includes(owner) && lower.includes(repo)) return true;
    }
  } catch {
    /* 目标无法解析时只按 GitHub 关键词判断 */
  }
  return false;
}

function hasExternalRefresh(body) {
  const m =
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>\s]+)/i.exec(String(body || ''));
  if (!m) return false;
  try {
    const u = new URL(m[1], 'https://github.com');
    return !/(^|\.)github\.com$/i.test(u.hostname);
  } catch {
    return true;
  }
}

/** 返回 HTML 页面的错误原因；合法或不像错误页时返回空字符串 */
function inspectHtml(body, target) {
  const html = String(body || '');
  if (!html.trim()) return '响应正文为空';
  if (!/<[a-z!][^>]*>/i.test(html)) return 'HTML 内容异常（缺少有效页面标记）';

  const title = extractTitle(html);
  const ghProjectTitle = /^GitHub\s*[-·:]/i.test(title);
  if (title && !ghProjectTitle && (ERROR_TITLE_RE.test(title) || SHORT_ERROR_TITLE_RE.test(title))) {
    return `返回了错误页面（标题：${truncate(title, 60)}）`;
  }

  if (STRONG_PAGE_ERROR_RE.test(html)) {
    return '返回了错误页面或人机验证页';
  }
  if (hasExternalRefresh(html)) {
    return '返回了外部跳转页面（疑似劫持）';
  }

  const text = visibleText(html);
  if (text.length < 2000 && (PAGE_ERROR_TEXT_RE.test(text) || ERROR_START_RE.test(text))) {
    return `返回了错误页面（正文：${truncate(text, 60)}）`;
  }

  if (isGithubTarget(target) && !hasGithubMarker(html, target)) {
    return '返回内容不含 GitHub 页面特征（疑似劫持页或镜像首页）';
  }
  return '';
}

function gitTarget(target) {
  try {
    const u = new URL(String(target || ''));
    const p = u.pathname || '';
    const service = String(u.searchParams.get('service') || '').toLowerCase();
    const infoRefs = /\/info\/refs\/?$/i.test(p);
    const smartService = /^git-(?:upload|receive)-pack$/.test(service);
    const action = /\/(?:git-upload-pack|git-receive-pack)\/?$/i.test(p);
    return { infoRefs, smartService, action, smart: (infoRefs && smartService) || action };
  } catch {
    return { infoRefs: false, smartService: false, action: false, smart: false };
  }
}

function isGitMedia(media) {
  return /^application\/x-git-/i.test(media);
}

function looksLikeGitAdvertisement(body) {
  const s = String(body || '').replace(/^\uFEFF/, '').trimStart();
  return (
    /^[0-9a-f]{4}# service=git-(?:upload|receive)-pack\b/i.test(s) ||
    /^# service=git-(?:upload|receive)-pack\b/i.test(s)
  );
}

function looksLikeDumbGitRefs(body) {
  const s = String(body || '').replace(/^\uFEFF/, '');
  return (
    /(?:^|\n)[0-9a-f]{40}\s+(?:HEAD|refs\/)/i.test(s) ||
    (/(?:^|\n)[0-9a-f]{40}\t/i.test(s))
  );
}

function validateGit(body, git) {
  if (looksLikeHtml(body)) return fail('HTTP 200 返回了 HTML 页面，而不是 git 协议响应');
  if (git.infoRefs && git.smartService) {
    if (!looksLikeGitAdvertisement(body)) {
      return fail('HTTP 200 返回内容不是有效的 git 协议响应');
    }
    return { ok: true, kind: 'git', body };
  }
  if (git.infoRefs) {
    if (!looksLikeGitAdvertisement(body) && !looksLikeDumbGitRefs(body)) {
      return fail('HTTP 200 返回内容不是有效的 git info/refs 响应');
    }
    return { ok: true, kind: 'git', body };
  }
  if (looksLikeGitAdvertisement(body)) return { ok: true, kind: 'git', body };
  return { ok: true, kind: 'git', body };
}

function jsonErrorReason(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const keys = Object.keys(parsed);
  if (!keys.length) return 'JSON 内容为空对象';
  const lower = keys.map((k) => k.toLowerCase());
  if (lower.includes('error') && !lower.some((k) => ['ok', 'data', 'result', 'results', 'items'].includes(k))) {
    const val = parsed.error;
    if (val) {
      const text = typeof val === 'string' ? val : JSON.stringify(val);
      return `返回了 JSON 错误响应（${truncate(text, 80)}）`;
    }
  }
  if (
    keys.length <= 2 &&
    lower.every((k) => ['error', 'errors', 'message', 'code', 'status', 'statuscode'].includes(k))
  ) {
    const msg = parsed.message || parsed.error || parsed.errors;
    if (msg) {
      const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
      if (/(?:error|not found|denied|forbidden|unauthorized|blocked|fail|rate limit|too many|错误|失败|不存在|拒绝|频繁)/i.test(text)) {
        return `返回了 JSON 错误响应（${truncate(text, 80)}）`;
      }
    }
    if (lower.includes('error') || lower.includes('errors')) {
      return '返回了 JSON 错误响应';
    }
  }
  return '';
}

function validateJson(body) {
  const text = String(body || '').replace(/^\uFEFF/, '').trim();
  if (!text) return fail('HTTP 200 响应正文为空');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('HTTP 200 返回的 JSON 内容无法解析');
  }
  const reason = jsonErrorReason(parsed);
  if (reason) return fail('HTTP 200 ' + reason);
  return { ok: true, kind: 'json', body };
}

function validateText(body) {
  const text = String(body || '').trim();
  if (!text) return fail('HTTP 200 响应正文为空');
  if (looksLikeHtml(text)) {
    const htmlErr = inspectHtml(text, null);
    if (htmlErr) return fail('HTTP 200 ' + htmlErr);
  } else if (text.length <= 600 && (PAGE_ERROR_TEXT_RE.test(text) || ERROR_START_RE.test(text))) {
    return fail(`HTTP 200 返回了错误文本（${truncate(text, 60)}）`);
  } else if (STRONG_PAGE_ERROR_RE.test(text)) {
    return fail(`HTTP 200 返回了错误页面内容（${truncate(text, 60)}）`);
  }
  return { ok: true, kind: 'text', body };
}

function validateHtml(body, target) {
  const reason = inspectHtml(body, target);
  if (reason) return fail('HTTP 200 ' + reason);
  return { ok: true, kind: 'html', body };
}

function isTextMedia(media) {
  return (
    media.startsWith('text/') ||
    media === 'application/javascript' ||
    media === 'application/ecmascript' ||
    media === 'application/xml' ||
    media === 'application/xhtml+xml' ||
    media.endsWith('+xml') ||
    media === 'application/x-yaml' ||
    media === 'application/yaml'
  );
}

function isJsonMedia(media) {
  return media === 'application/json' || media === 'text/json' || media.endsWith('+json');
}

/**
 * 校验一次上游响应是否可作为代理结果。
 * @param {object} r net.request 的返回结构
 * @param {string} target 原始目标地址
 * @returns {{ok:boolean, kind:string, body?:string, contentType?:string, error?:string}}
 */
function validateProxyResponse(r, target) {
  if (!r) return fail('未收到上游响应');
  if (r.error) return fail(`请求失败（${r.error}）`);
  if (!r.code) return fail('未收到 HTTP 响应');
  if (r.code !== 200) return fail(`HTTP ${r.code}`);

  const body = r.body == null ? '' : String(r.body);
  const bytes = typeof r.bytes === 'number' ? r.bytes : Buffer.byteLength(body);
  if (bytes === 0 || body.length === 0) {
    return fail('HTTP 200 响应正文为空');
  }

  const media = parseMediaType(r.ctype);
  const git = gitTarget(target);
  const originalCtype = String(r.ctype || '').trim();

  // 1) git Smart HTTP：目标明确或响应声明为 git 媒体类型
  if (git.smart || git.infoRefs || isGitMedia(media)) {
    const v = validateGit(body, git);
    if (!v.ok) return v;
    const svc = /service=git-(upload|receive)-pack/i.exec(body);
    const gitCtype = svc
      ? `application/x-git-${svc[1].toLowerCase()}-pack-advertisement`
      : isGitMedia(media)
        ? originalCtype
        : 'application/x-git-upload-pack-result';
    return { ...v, contentType: originalCtype && isGitMedia(media) ? originalCtype : gitCtype };
  }
  if (looksLikeGitAdvertisement(body)) {
    return { ok: true, kind: 'git', body, contentType: originalCtype || 'application/x-git-upload-pack-advertisement' };
  }

  // 2) HTML 页面
  if (media === 'text/html' || media === 'application/xhtml+xml') {
    const v = validateHtml(body, target);
    return v.ok ? { ...v, contentType: originalCtype || 'text/html; charset=utf-8' } : v;
  }

  // 3) 显式的非 HTML 文本 / JSON / 二进制类型
  if (isJsonMedia(media)) {
    const v = validateJson(body);
    return v.ok ? { ...v, contentType: originalCtype || 'application/json; charset=utf-8' } : v;
  }
  if (isTextMedia(media)) {
    const v = validateText(body);
    return v.ok ? { ...v, contentType: originalCtype || 'text/plain; charset=utf-8' } : v;
  }
  if (media && media !== 'application/octet-stream' && media !== 'binary/octet-stream') {
    // 显式二进制类型（图片、字体、压缩包等）：只要非空即可透传；
    // 若正文明显是 HTML 错误页则按错误处理。
    if (looksLikeHtml(body)) {
      const err = inspectHtml(body, target);
      if (err) return fail('HTTP 200 ' + err);
    }
    return { ok: true, kind: 'binary', body, contentType: originalCtype };
  }

  // 4) 缺失或通用 octet-stream：按正文特征嗅探
  if (looksLikeHtml(body)) {
    const v = validateHtml(body, target);
    return v.ok ? { ...v, contentType: 'text/html; charset=utf-8' } : v;
  }
  const trimmed = body.replace(/^\uFEFF/, '').trim();
  if (/^[\[{]/.test(trimmed)) {
    const v = validateJson(body);
    return v.ok ? { ...v, contentType: 'application/json; charset=utf-8' } : v;
  }
  const v = validateText(body);
  return v.ok ? { ...v, contentType: originalCtype || 'text/plain; charset=utf-8' } : v;
}

module.exports = {
  validateProxyResponse,
  inspectHtml,
  parseMediaType,
  looksLikeHtml,
  looksLikeGitAdvertisement,
  gitTarget,
};
