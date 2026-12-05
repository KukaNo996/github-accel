'use strict';

/**
 * GitHub 加速站 —— 单端口 HTTP 服务
 * 静态页面 + 监测 API + 按需测速
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const config = require('./lib/config');
const engine = require('./lib/engine');
const repo = require('./lib/repo');
const webproxy = require('./lib/webproxy');
const proxyRouter = require('./lib/proxy-router');
const userauth = require('./lib/userauth');
const appdb = require('./lib/appdb');
const saApi = require('./lib/standalone/api');
const saAuth = require('./lib/standalone/auth');
const saDb = require('./lib/standalone/db');
const trending = require('./lib/trending');
const statusLib = require('./lib/status');
const reports = require('./lib/reports');
const subscriptions = require('./lib/subscriptions');
const netcheck = require('./lib/netcheck');
const { checkSpeed } = require('./lib/checks');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

/* 简单限流：按 IP 记录测速请求 */
const speedHits = new Map();
function allowSpeed(ip) {
  const now = Date.now();
  const rec = speedHits.get(ip) || { count: 0, reset: now + 60_000 };
  if (now > rec.reset) {
    rec.count = 0;
    rec.reset = now + 60_000;
  }
  rec.count += 1;
  speedHits.set(ip, rec);
  if (speedHits.size > 2000) speedHits.clear();
  return rec.count <= 12;
}

/* 网页代理限流：每分钟 40 次 */
const webHits = new Map();
function allowWeb(ip) {
  const now = Date.now();
  const rec = webHits.get(ip) || { count: 0, reset: now + 60_000 };
  if (now > rec.reset) {
    rec.count = 0;
    rec.reset = now + 60_000;
  }
  rec.count += 1;
  webHits.set(ip, rec);
  if (webHits.size > 2000) webHits.clear();
  return rec.count <= 40;
}

function sendJson(res, code, obj, cache = 'no-store') {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': cache,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendFile(res, filePath, isHead) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const isHtml = ext === '.html';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    if (isHead) return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (Array.isArray(xf) ? xf[0] : String(xf || '').split(',')[0]).trim() || req.socket.remoteAddress || 'unknown';
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

const SESSION_COOKIE = 'ga_uid';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function parseCookies(header) {
  const out = {};
  String(header || '')
    .split(';')
    .forEach((part) => {
      const i = part.indexOf('=');
      if (i < 0) return;
      const k = part.slice(0, i).trim();
      if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
    });
  return out;
}

/** 本地票据校验：票据哈希存在且未过期 */
function localTicket(ticket) {
  const raw = String(ticket || '').trim();
  if (!/^[a-f0-9]{32,128}$/i.test(raw)) return { ok: false, reason: 'ticket-invalid', detail: '票据格式不符' };
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const rows = saDb.selectRows('proxy_tickets', {
    filters: [{ column: 'ticket_hash', op: 'eq', value: hash }],
    limit: 1,
  });
  const row = rows[0];
  if (!row) return { ok: false, reason: 'ticket-invalid', detail: '票据不存在或已失效' };
  if (new Date(row.exp).getTime() < Date.now()) return { ok: false, reason: 'ticket-invalid', detail: '票据已过期' };
  return { ok: true, uid: row.owner_id };
}

function sessionFromRequest(req) {
  // 独立部署版：会话来自本地库（Cookie ga_session），不再依赖平台签名 Cookie
  const token = saApi.cookieToken(req);
  if (!token) return null;
  const user = saAuth.userBySession(token);
  if (!user) return null;
  return { uid: user.id, email: user.email };
}

function sessionCookieHeaders(uid) {
  const exp = String(Date.now() + SESSION_TTL_MS);
  const sig = userauth.signSession(uid, exp);
  const base = `Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax; HttpOnly`;
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(uid)}; ${base}`,
    `ga_exp=${exp}; ${base}`,
    `ga_sig=${sig}; ${base}`,
  ];
}

function clearSessionCookieHeaders() {
  const base = 'Path=/; Max-Age=0; SameSite=Lax; HttpOnly';
  return [`${SESSION_COOKIE}=; ${base}`, `ga_exp=; ${base}`, `ga_sig=; ${base}`];
}

/** 状态页（拦截 / 抓取失败）统一做成居中卡片，与站点视觉一致 */function renderStatusPage({ status, title, message, category, hint }) {
  const accent = status === 403 ? '#f0883e' : '#f85149';
  const icon =
    status === 403
      ? '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5.2c0 4.3-2.9 7.4-7 8.8-4.1-1.4-7-4.5-7-8.8V6l7-3z"/><path d="M9.2 9.2l5.6 5.6"/></svg>'
      : '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5.2c0 4.3-2.9 7.4-7 8.8-4.1-1.4-7-4.5-7-8.8V6l7-3z"/><path d="M12 8v4.4"/><circle cx="12" cy="15.8" r=".9" fill="currentColor" stroke="none"/></svg>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
background:radial-gradient(1000px 520px at 50% -8%,#182030 0%,#0b0e15 55%,#07090e 100%);
color:#e6edf3;font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.card{position:relative;width:100%;max-width:440px;padding:34px 30px 26px;text-align:center;
border:1px solid #262d38;border-radius:20px;
background:linear-gradient(180deg,rgba(22,27,34,.97),rgba(13,17,23,.97));
box-shadow:0 24px 60px rgba(0,0,0,.55)}
.card::before{content:"";position:absolute;inset:0;border-radius:20px;pointer-events:none;
background:radial-gradient(320px 160px at 50% 0,${accent}22,transparent 70%)}
.icon{width:60px;height:60px;margin:0 auto 16px;border-radius:17px;display:grid;place-items:center;
background:${accent}1a;border:1px solid ${accent}55;color:${accent}}
h1{margin:0 0 9px;font-size:19px;font-weight:600;letter-spacing:.2px}
.msg{margin:0 0 18px;color:#b1bac4;font-size:13.5px;word-break:break-word}
.meta{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-bottom:20px}
.chip{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid #30363d;color:#8b949e;background:#161b22}
.btn{display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 22px;
border-radius:10px;border:1px solid #2ea043;background:#238636;color:#fff;text-decoration:none;font-weight:600;font-size:13.5px}
.btn:hover{background:#2ea043;border-color:#3fb950}
.hint{margin:15px 0 0;font-size:12px;color:#6e7681;line-height:1.6}
.brand{margin-top:20px;font-size:11px;letter-spacing:.14em;color:#41474f}
</style>
</head>
<body>
<main class="card" role="alert">
  <div class="icon">${icon}</div>
  <h1>${escapeHtml(title)}</h1>
  <p class="msg">${escapeHtml(message)}</p>
  <div class="meta">
    <span class="chip">HTTP ${Number(status) || 403}</span>
    ${category ? `<span class="chip">类别 ${escapeHtml(category)}</span>` : ''}
  </div>
  <a class="btn" href="/">返回加速站</a>
  <p class="hint">${escapeHtml(hint)}</p>
  <div class="brand">加速导航</div>
</main>
</body>
</html>`;
}

function readBody(req, limit = 4096) {  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        resolve('');
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  // 会话：登录后建立服务端可识别的 Cookie，用于封禁拦截与后台权限判断
  if (route === '/api/session') {
    if (req.method === 'POST') {
      let body = {};
      try {
        const raw = await readBody(req, 4096);
        if (raw) body = JSON.parse(raw);
      } catch {
        body = {};
      }
      const ticket = String((body && body.ticket) || '').trim();
      if (!ticket) {
        return sendJson(res, 400, { ok: false, code: 'TICKET_REQUIRED', error: '缺少登录票据' }, 'no-store');
      }
      const who = localTicket(ticket);
      if (!who.ok) {
        return sendJson(res, 401, { ok: false, code: 'TICKET_INVALID', error: '登录票据无效或已过期，请重新登录' }, 'no-store');
      }
      const st = await appdb.userStatus(who.uid);
      const admins = await appdb.adminUids();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': sessionCookieHeaders(who.uid),
      });
      return res.end(JSON.stringify({ ok: true, uid: who.uid, banned: st.banned === true, admin: admins.set.has(who.uid) }));
    }

    if (req.method === 'DELETE') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': clearSessionCookieHeaders(),
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    const s = sessionFromRequest(req);
    if (!s) return sendJson(res, 200, { ok: true, signedIn: false }, 'no-store');
    const st = await appdb.userStatus(s.uid);
    const admins = await appdb.adminUids();
    return sendJson(
      res,
      200,
      { ok: true, signedIn: true, uid: s.uid, banned: st.banned === true, admin: admins.set.has(s.uid) },
      'no-store',
    );
  }

  // 全站登录门禁：除会话与凭据签发接口外，其余接口都必须有有效登录会话
  // （/api/proxy/grant 自身校验一次性票据，是建立会话的前置步骤，不能反过来被门禁拦住）
  const gated = sessionFromRequest(req);
  const gateExempt = route === '/api/session' || route === '/api/proxy/grant' || route === '/api/health';
  if (!gated && !gateExempt) {
    return sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录或注册后再访问' }, 'no-store');
  }

  // 当前生效的数据源配置（公开只读，后台可改，改后 30 秒内生效）
  if (route === '/api/sources' && req.method === 'GET') {
    const list = await appdb.activeSources();
    return sendJson(
      res,
      200,
      {
        ok: true,
        items: list.map((s) => ({
          id: s.id,
          label: s.label,
          url: s.url || '',
          kind: s.kind || 'page',
          search: Boolean(s.search),
          fromConfig: Boolean(s.fromConfig),
        })),
      },
      'no-store',
    );
  }

  // 统一代理路由：/proxy?u=<目标>，同时支持路径式 /proxy/<目标>
  if (route === '/proxy' || route.startsWith('/proxy/')) {
    return proxyRouter.handle(req, res, url);
  }

  // 路由凭据签发：登录态换取 uid + 服务端签名。
  // 主通道是「一次性票据」：登录成功后前端把票据哈希写入云数据库，这里查库取身份，
  // 避免服务端直接出网校验令牌（云端反代会改写 Origin 导致被拒）。
  // 兼容通道仍是 Authorization: Bearer <access token>。
  if (route === '/api/proxy/grant') {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '请使用 POST' }, 'no-store');
    }

    let body = {};
    try {
      const raw = await readBody(req, 4096);
      if (raw) body = JSON.parse(raw);
    } catch {
      body = {};
    }

    const ticket = String((body && body.ticket) || url.searchParams.get('ticket') || '').trim();
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));

    const who = ticket ? localTicket(ticket) : { ok: false, reason: 'missing-token' };

    if (!who.ok) {
      const reasons = {
        'missing-token': ['AUTH_REQUIRED', '缺少登录凭证，请先完成邮箱登录'],
        'invalid-session': ['AUTH_INVALID', '登录状态已失效，请重新登录'],
        'ticket-invalid': ['TICKET_INVALID', '登录票据无效或已过期，请重新登录'],
        'cloud-unreachable': ['CLOUD_UNREACHABLE', '暂时无法连接账号服务，请稍后重试'],
        'cloud-error': ['CLOUD_ERROR', '账号服务返回异常，请稍后重试'],
        'cloud-bad-json': ['CLOUD_BAD_RESPONSE', '账号服务响应格式异常'],
        'no-identity': ['NO_IDENTITY', '账号服务未返回用户标识，无法签发路由凭据'],
      };
      const [code, error] = reasons[who.reason] || ['GRANT_FAILED', '签发路由凭据失败'];
      const httpCode =
        who.reason === 'missing-token' || who.reason === 'invalid-session' || who.reason === 'ticket-invalid'
          ? 401
          : who.reason === 'cloud-error' || who.reason === 'no-identity'
            ? 502
            : 402;
      const diag = [
        userauth.CLOUD_ENDPOINT ? 'endpoint=' + userauth.CLOUD_ENDPOINT : '',
      ].filter(Boolean).join(', ');
      const detail = who.detail ? `（详情：${who.detail}${diag ? '；' + diag : ''}）` : '';
      return sendJson(res, httpCode, { ok: false, code, error: error + detail }, 'no-store');
    }

    const sig = userauth.signUid(who.uid);
    return sendJson(
      res,
      200,
      { ok: true, uid: who.uid, sig, authMode: 'user-credential' },
      'no-store',
    );
  }

  if (route === '/api/proxy/stats' && req.method === 'GET') {
    return sendJson(res, 200, proxyRouter.stats(), 'no-store');
  }
  if (route === '/api/proxy/health' && req.method === 'GET') {
    return sendJson(res, 200, proxyRouter.health(), 'no-store');
  }
  if (route === '/api/proxy/logs' && req.method === 'GET') {
    const gate = proxyRouter.authorize(req, url);
    if (!gate.ok) return sendJson(res, gate.code, { ok: false, error: gate.error });
    return sendJson(res, 200, proxyRouter.logs(Number(url.searchParams.get('limit') || 50)), 'no-store');
  }

  if (route === '/api/public/catalog.json' || route === '/catalog.json') {
    const snap = engine.snapshot();
    const items = (snap.hosts || []).map((h) => ({
      host: h.host,
      name: h.name,
      base: h.baseUrl,
      kind: h.kind,
      status: h.status,
      capabilities: { file: h.status !== 'removed' && (h.kind === 'download' || h.kind === 'both'), web: Boolean(h.webOk) },
      latencyMs: h.latencyMs || null,
      speedBps: h.speedBps || null,
      checks: h.checks || 0,
      okRate: h.checks ? Math.round((h.okChecks / h.checks) * 1000) / 1000 : null,
      lastCheckedAt: h.lastCheckedAt,
      removedAt: h.removedAt || null,
      removedReason: h.removedReason || null,
    }));

    const payload = {
      schemaVersion: 1,
      // 用「数据生成时刻」而不是当前时刻：否则每次请求内容都不同，ETag/缓存全部失效
      generatedAt: snap.updatedAt || snap.serverTime,
      round: snap.round,
      thresholds: {
        minSpeedBps: snap.thresholds.minSpeedBps,
        fastSpeedBps: snap.thresholds.fastSpeedBps,
        maxLatencyMs: snap.thresholds.maxLatencyMs,
      },
      counts: {
        total: items.length,
        active: items.filter((i) => i.status !== 'removed').length,
        healthy: items.filter((i) => i.status === 'fast' || i.status === 'ok').length,
      },
      items,
    };

    const body = JSON.stringify(payload);
    const etag =
      'W/"cat-' + snap.round + '-' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
    const head = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
      'Access-Control-Allow-Origin': '*',
      ETag: etag,
    };

    const normTag = (v) => String(v || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && normTag(inm) === normTag(etag)) {
      res.writeHead(304, head);
      return res.end();
    }
    res.writeHead(200, head);
    return res.end(body);
  }

  if (route === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, engine.snapshot());
  }

  if (route === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      round: engine.state.round,
      hosts: engine.state.hosts.length,
    });
  }

  if (route === '/api/refresh' && req.method === 'POST') {
    const r = engine.manualRefresh();
    return sendJson(res, r.started ? 202 : 429, r);
  }

  if (route === '/api/speed' && req.method === 'GET') {
    const host = String(url.searchParams.get('host') || '').toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
      return sendJson(res, 400, { ok: false, error: 'invalid host' });
    }
    if (!allowSpeed(clientIp(req))) {
      return sendJson(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
    }
    const item = engine.state.hosts.find((h) => h.host === host);
    if (!item) return sendJson(res, 404, { ok: false, error: '镜像不在目录中' });

    const t0 = Date.now();
    const r = await checkSpeed(item.baseUrl);
    return sendJson(res, 200, {
      ok: r.ok,
      host,
      speedBps: r.speedBps,
      sampleBytes: r.bytes,
      elapsedMs: Date.now() - t0,
      error: r.error || '',
    });
  }

  if (route === '/api/history' && req.method === 'GET') {
    const host = String(url.searchParams.get('host') || '').toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit') || 40), 200);
    const items = engine.state.logs.filter((l) => !host || l.host === host).slice(0, limit);
    return sendJson(res, 200, { host, items });
  }

  // 仓库浏览代理
  if (route === '/api/repo' && req.method === 'GET') {
    const info = repo.parseRepo(url.searchParams.get('repo'));
    if (!info) return sendJson(res, 400, { ok: false, error: '请输入 作者/仓库名' });
    try {
      const meta = await repo.getRepoMeta(info.full);
      const tree = await repo.getTree(info.full, meta.branch);
      return sendJson(res, 200, { ok: true, meta, tree }, 'public, max-age=120');
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message || '仓库读取失败' });
    }
  }

  if (route === '/api/releases' && req.method === 'GET') {
    const info = repo.parseRepo(url.searchParams.get('repo'));
    if (!info) return sendJson(res, 400, { ok: false, error: '请输入 作者/仓库名' });
    try {
      const items = await repo.getReleases(info.full, 8);
      return sendJson(res, 200, { ok: true, repo: info.full, items }, 'public, max-age=120');
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message || 'Releases 获取失败' });
    }
  }

  if (route === '/api/repo/file' && req.method === 'GET') {
    const info = repo.parseRepo(url.searchParams.get('repo'));
    const path = String(url.searchParams.get('path') || '');
    const branch = String(url.searchParams.get('branch') || '');
    if (!info || !path) return sendJson(res, 400, { ok: false, error: '参数不完整' });
    try {
      const data = await repo.getFile(info.full, branch || 'main', path);
      return sendJson(res, 200, { ok: true, path, data }, 'public, max-age=120');
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message || '文件读取失败' });
    }
  }

  // 仓库文件下载：服务端流式转发，强制 attachment，避免文本被浏览器直接展示
  if (route === '/api/repo/download' && req.method === 'GET') {
    const info = repo.parseRepo(url.searchParams.get('repo'));
    const path = String(url.searchParams.get('path') || '');
    const branch = String(url.searchParams.get('branch') || '');
    if (!info || !path) return sendJson(res, 400, { ok: false, error: '参数不完整' });
    try {
      await repo.downloadFile(info.full, branch || 'main', path, res);
    } catch (e) {
      if (!res.headersSent) return sendJson(res, 502, { ok: false, error: e.message || '文件下载失败' });
      res.destroy();
    }
    return;
  }

  if (route === '/api/status' && req.method === 'GET') {
    const snap = engine.snapshot();
    const now = Date.now();
    const interval = (snap.checkIntervalMin || 10) * 60000;
    const lastRound = snap.updatedAt ? new Date(snap.updatedAt).getTime() : 0;
    const age = lastRound ? now - lastRound : Infinity;
    const tr = trending.status();

    // 时间范围：24 小时 / 7 天 / 30 天
    const range = ['24h', '7d', '30d'].includes(String(url.searchParams.get('range')))
      ? String(url.searchParams.get('range'))
      : '24h';
    const hours = range === '24h' ? 24 : range === '7d' ? 168 : 720;
    const since = now - hours * 3600 * 1000;
    const buckets = (snap.uptime || []).filter((b) => new Date(b.h + ':00:00Z').getTime() >= since);

    const step = Math.max(1, Math.ceil(buckets.length / 90));
    const bars = [];
    for (let i = 0; i < buckets.length; i += step) {
      const chunk = buckets.slice(i, i + step);
      const a = chunk.reduce((s, x) => s + x.a, 0);
      const k = chunk.reduce((s, x) => s + x.k, 0);
      bars.push({ t: chunk[0].h, ratio: a ? k / a : 0, samples: chunk.reduce((s, x) => s + x.n, 0) });
    }
    const sumA = buckets.reduce((s, x) => s + x.a, 0);
    const sumK = buckets.reduce((s, x) => s + x.k, 0);
    const uptimePct = sumA ? Math.round((sumK / sumA) * 1000) / 10 : null;

    // 组件判定与每日归档共用 lib/status.js，避免两处口径不一致
    const comps = statusLib.computeComponents({
      snap,
      trendStatus: tr,
      uptimeSec: process.uptime(),
    });
    const monthly = statusLib.monthly(
      engine.state,
      comps,
      String(url.searchParams.get('m') || '') || undefined
    );
    const hourly = statusLib.hourly(
      engine.state,
      comps,
      Number(url.searchParams.get('h') || 24)
    );

    const down = comps.filter((c) => c.status === 'down').length;
    const degraded = comps.filter((c) => c.status === 'degraded').length;
    const overall = down ? 'down' : degraded ? 'degraded' : 'operational';

    return sendJson(
      res,
      200,
      {
        ok: true,
        at: snap.serverTime,
        range,
        overall,
        uptimePct,
        round: snap.round,
        updatedAt: snap.updatedAt,
        components: comps,
        monthly,
        hourly,
        bars,
        history: snap.trend.map((p) => ({ t: p.t, healthy: p.healthy, active: p.active })),
        events: snap.events.slice(0, 12),
      },
      'no-store'
    );
  }

  if (route === '/api/trending' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    const type = url.searchParams.get('type') === 'all' ? 'all' : 'week';
    const pageSize = Math.max(1, Math.min(Number(url.searchParams.get('pageSize') || 10), 50));
    const asked = Math.max(1, Math.min(Number(url.searchParams.get('page') || 1), 1000));

    const r = await trending.get(type, { force });
    if (!r.ok) return sendJson(res, 502, r, 'no-store');

    const all = (r.data && r.data.items) || [];
    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(asked, totalPages);
    const items = all.slice((page - 1) * pageSize, page * pageSize);

    return sendJson(
      res,
      200,
      {
        ...r,
        data: {
          ...r.data,
          items,
          paging: { page, pageSize, total, totalPages, hasMore: page < totalPages, hasPrev: page > 1 },
        },
      },
      'no-store'
    );
  }

  if (route === '/api/report' && req.method === 'POST') {
    const raw = await readBody(req);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      body = {};
    }
    const r = await reports.submit({
      url: body.url,
      note: body.note,
      kind: body.kind,
      ip: clientIp(req),
      ua: req.headers['user-agent'],
    });
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (route === '/api/report-quota' && req.method === 'GET') {
    const q = reports.quota(clientIp(req), req.headers['user-agent']);
    return sendJson(res, 200, { ok: true, ...q });
  }

  if (route === '/api/reports' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, items: reports.list(20), stats: reports.stats() });
  }

  /**
   * 全量导出：镜像状态 + 上报记录，用于备份与「导入后一键重建站点」。
   * 备份的 state.hosts / reports 可直接写回 seed/state.json、seed/reports.json，
   * 重新发布后运行期目录会按种子初始化，得到与导出时一致的站点。
   * 若设置了 BACKUP_TOKEN，则必须带 ?token= 才能读取。
   */
  if (route === '/api/admin/export' && req.method === 'GET') {
    const need = process.env.BACKUP_TOKEN || '';
    if (need && (url.searchParams.get('token') || '') !== need) {
      return sendJson(res, 401, { ok: false, error: '无权访问' });
    }
    return sendJson(res, 200, {
      ok: true,
      kind: 'github-accel-backup',
      version: 2,
      exportedAt: new Date().toISOString(),
      state: engine.state,
      reports: reports.all(),
    });
  }

  /* ---------------- 网络检测 ---------------- */

  if (route === '/api/netcheck' && req.method === 'GET') {
    const xff = req.headers['x-forwarded-for'];
    const chain = (Array.isArray(xff) ? xff.join(',') : String(xff || ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const ip = chain[0] || req.socket.remoteAddress || 'unknown';
    const snap = engine.snapshot();
    const healthy = (snap.hosts || []).filter((h) => h.status === 'fast' || h.status === 'ok');
    return sendJson(res, 200, {
      ok: true,
      ip,
      chain,
      ua: req.headers['user-agent'] || '',
      // 服务端自身对 GitHub 的直连能力，用于区分「站点问题」与「用户网络问题」
      serverDirect: healthy.some((h) => h.source === 'seed' && h.status === 'fast'),
      healthyNodes: healthy.length,
      totalNodes: (snap.hosts || []).filter((h) => h.status !== 'removed').length,
      stats: netcheck.summary(),
      at: new Date().toISOString(),
    });
  }

  // 检测结果上报：用于统计检测次数、去重人数与直连占比
  if (route === '/api/netcheck/report' && req.method === 'POST') {
    const raw = await readBody(req, 2048);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      body = {};
    }
    const level = ['good', 'warn', 'bad'].includes(body.level) ? body.level : 'bad';
    netcheck.record({
      ip: clientIp(req),
      level,
      okCount: Number(body.okCount) || 0,
      total: Number(body.total) || 0,
      avgMs: Number(body.avgMs) || 0,
    });
    return sendJson(res, 200, { ok: true, stats: netcheck.summary() });
  }

  if (route === '/api/netcheck/stats' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...netcheck.summary() });
  }

  /* ---------------- 节点订阅 ---------------- */

  // 订阅输出：外部可直接拉取当前节点库快照
  if (route === '/api/subscriptions/feed.json' || route === '/subscriptions.json') {
    const feed = subscriptions.exportFeed(engine.state.hosts);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ETag: `"${crypto.createHash('sha1').update(JSON.stringify(feed)).digest('hex')}"`,
    });
    return res.end(JSON.stringify(feed));
  }

  if (route === '/api/subscriptions' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...subscriptions.list() });
  }

  if (route === '/api/subscriptions' && req.method === 'POST') {
    const raw = await readBody(req, 8192);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      body = {};
    }
    const action = body.action || 'add';
    if (action === 'add') return sendJson(res, 200, subscriptions.add(body));
    if (action === 'update') return sendJson(res, 200, subscriptions.update(body.id, body));
    if (action === 'remove') return sendJson(res, 200, subscriptions.remove(body.id));
    if (action === 'run') {
      const r = await subscriptions.runSource(body.id, { force: true });
      return sendJson(res, 200, r);
    }
    return sendJson(res, 400, { ok: false, error: '未知操作' });
  }

  if (url.pathname === '/web') {
    const u = url.searchParams.get('u') || '';
    if (!webproxy.normalizeTarget(u)) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta charset="utf-8"><p style="font:14px sans-serif;padding:20px">只支持 github.com 页面地址</p>');
    }
    if (!allowWeb(clientIp(req))) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta charset="utf-8"><p style="font:14px sans-serif;padding:20px">访问过于频繁，请稍后再试</p>');
    }
    try {
      // 复用统一路由的选路、失败切换与结果缓存，避免 /web 与 /proxy 行为分叉
      const page = await proxyRouter.renderWebPage(u);
      if (url.searchParams.get('check')) {
        return sendJson(res, 200, { ok: true, via: page.host, target: u, cached: page.cached });
      }
      const body = Buffer.from(page.html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'SAMEORIGIN',
        // 允许 https 图片/样式/字体（GitHub 静态资源在 github.githubassets.com），
        // 但仍禁止脚本执行，避免代理页变成 XSS 载体。
        'Content-Security-Policy': proxyRouter.WEB_CSP,
        'X-Proxy-Host': page.host,
        'X-Proxy-Attempts': String(page.attempts),
        'X-Proxy-Cache': page.cached ? 'hit' : 'miss',
      });
      return res.end(body);
    } catch (e) {
      const blocked = e && e.code === 'CONTENT_BLOCKED';
      if (url.searchParams.get('check')) {
        return sendJson(res, blocked ? 403 : 502, {
          ok: false,
          code: blocked ? 'CONTENT_BLOCKED' : undefined,
          error: e.message || '页面抓取失败',
        });
      }
      res.writeHead(blocked ? 403 : 502, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        renderStatusPage({
          status: blocked ? 403 : 502,
          title: blocked ? '内容已屏蔽' : '页面抓取失败',
          message: blocked
            ? e.message || '该内容不符合本站收录规范，已屏蔽'
            : e.message || '目标页面暂时无法加载，请稍后重试',
          category: blocked ? e.category || '' : '',
          hint: blocked
            ? '若你认为属于误判，可在站内提交反馈，我们会复核规则。'
            : '可返回站内换用其他镜像，或稍后再试。',
        })
      );
    }
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  // 封禁拦截：已登录且被封禁的用户，页面与接口统一拒绝
  try {
    const rawUrl0 = String(req.url || '');
    const isSessionApi = rawUrl0.startsWith('/api/session');
    if (!isSessionApi) {
      const sess = sessionFromRequest(req);
      if (sess) {
        const st = saAuth.bannedInfo(sess.uid);
        if (st.ok && st.banned) {
          if (rawUrl0.startsWith('/api/')) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ ok: false, code: 'USER_BANNED', error: '账号已被限制访问' }));
          }
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(
            renderStatusPage({
              status: 403,
              title: '无访问权限',
              message: st.reason ? `账号已被限制访问：${st.reason}` : '你的账号已被管理员限制访问本站。',
              hint: '如认为处理有误，可联系管理员或在反馈渠道提交申诉。',
            }),
          );
        }
      }
    }
  } catch (e) {
    console.warn('[gate] 封禁检查失败，放行:', e && e.message);
  }

  // 独立部署接口：账号体系与通用数据接口
  try {
    const apiUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (apiUrl.pathname.startsWith('/api/auth/') || apiUrl.pathname.startsWith('/api/db/')) {
      const handled = await saApi.handle(req, res, apiUrl);
      if (handled !== false) return;
    }
  } catch (e) {
    console.warn('[api] 独立接口异常:', e && e.message);
  }

  // 兼容「代理式」调用：部分软件会把目标写在请求行里（absolute-form），
  // 只把 /proxy?sharecode= 作为基地址。这里把目标转成统一的 u 参数再处理，
  // 否则这类客户端会因为拿不到目标而失败。
  let reqUrl = req.url || '/';
  if (/^https?:\/\//i.test(reqUrl)) {
    try {
      const abs = new URL(reqUrl);
      const own = String(req.headers.host || '').toLowerCase();
      if (abs.host.toLowerCase() !== own) {
        reqUrl = '/proxy?u=' + encodeURIComponent(abs.toString());
      } else {
        reqUrl = abs.pathname + abs.search;
      }
    } catch {
      /* 解析失败则按原样处理 */
    }
  }

  let url;
  try {
    url = new URL(reqUrl, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }

  /**
   * 前缀拼接兼容：主流工具（gh-proxy、gitmirror、dev-sidecar 的 redirect/proxy 规则等）
   * 的用法是「镜像站地址 + 原始链接」，例如 https://mirror/https://github.com/a/b。
   * 这里把根路径上直接出现的 http(s):// 目标转成统一的 u 参数，做到直接替换域名即可用。
   */
  if (/^\/(https?:\/\/)/i.test(url.pathname)) {
    const sp = new URLSearchParams(url.search);
    const share = sp.get('sharecode');
    const token = sp.get('token');
    sp.delete('sharecode');
    sp.delete('token');
    const rest = sp.toString();
    const target = url.pathname.slice(1) + (rest ? '?' + rest : '');
    let next = '/proxy?u=' + encodeURIComponent(target);
    if (share) next += '&sharecode=' + encodeURIComponent(share);
    if (token) next += '&token=' + encodeURIComponent(token);
    url = new URL(next, url.origin);
  }

  // 沙箱休眠唤醒后定时器不会自动补跑，把「有请求」当作唤醒信号：
  // 数据陈旧就立即补一轮，让用户打开页面后几十秒内看到新数据，
  // 而不是等下一个整点。内部有三重节流，不会放大检测频率。
  try {
    engine.wakeIfStale();
  } catch (e) {
    console.warn('[engine] 唤醒检查异常:', e && e.message);
  }

  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/web' ||
    url.pathname === '/proxy' ||
    url.pathname.startsWith('/proxy/')
  ) {
    handleApi(req, res, url).catch((e) => {
      console.error('[api]', e && e.message);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
    });
    return;
  }

  // /p 别名已移除：明确返回 404，避免被单页兜底成首页
  if (url.pathname === '/p' || url.pathname.startsWith('/p/')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found: the /p alias has been removed, use /proxy?u=<target> instead');
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end('Method Not Allowed');
  }

  const rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') return sendFile(res, path.join(PUBLIC_DIR, 'index.html'), req.method === 'HEAD');

  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(target, (err, st) => {
    if (!err && st.isFile()) return sendFile(res, target, req.method === 'HEAD');
    // 单页应用兜底
    return sendFile(res, path.join(PUBLIC_DIR, 'index.html'), req.method === 'HEAD');
  });
});

server.keepAliveTimeout = 65_000;
// 高星榜全量重建含 5 页搜索，实测约 90 秒；请求头超时必须覆盖该耗时，
// 否则手动刷新会在构建完成前被服务端断开。
server.headersTimeout = 150_000;

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[server] listening on 0.0.0.0:${config.port}`);
  engine.start();
  trending.restore();

  // 榜单：启动后预热两份缓存，之后按各自 TTL 刷新
  setTimeout(() => {
    trending.get('week').catch((e) => console.warn('[trending] 周榜生成失败:', e.message));
  }, 20_000).unref?.();
  setTimeout(() => {
    trending.get('all').catch((e) => console.warn('[trending] 高星榜生成失败:', e.message));
  }, 40_000).unref?.();

  setInterval(() => {
    trending.get('week').catch(() => {});
  }, 2 * 60 * 60 * 1000).unref?.();
  setInterval(() => {
    trending.get('all').catch(() => {});
  }, 12 * 60 * 60 * 1000).unref?.();
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
});
