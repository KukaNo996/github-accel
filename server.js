'use strict';

/**
 * GitHub 加速站 —— 单端口 HTTP 服务
 * 静态页面 + 监测 API + 按需测速
 */

// 必须在所有模块之前：config 及各模块在 require 时就会读取 process.env，
// 而托管面板的环境变量是文件形式（.env），不自己加载就对进程不可见。
require('./lib/envfile').load();

// 时区固定在东八区：容器默认 UTC，会让「本周」从周一 08:00（北京时间）才切换，
// 备份文件名也会显示成 UTC 时刻，排障时与北京时间对不上。
// 必须在任何 Date 使用之前设置；TZ 已在 .env 或真实环境变量中给出时以外部为准。
if (!process.env.TZ) process.env.TZ = 'Asia/Shanghai';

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
const appdb = require('./lib/appdb');
const trending = require('./lib/trending');
const trendingScheduler = require('./lib/trending-scheduler');
const statusLib = require('./lib/status');
const reports = require('./lib/reports');
const subscriptions = require('./lib/subscriptions');
const netcheck = require('./lib/netcheck');
const backupjob = require('./lib/backupjob');
const { checkSpeed } = require('./lib/checks');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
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

/**
 * 静态资源版本号：由 app.js / style.css 的 mtime + 大小派生。
 * 内容一变，HTML 里引用的 ?v= 就变，CDN 与浏览器必然回源取新文件，
 * 避免「新 HTML + 旧 CSS」这种半新半旧的混合状态。
 */
let assetVerCache = { at: 0, v: '0' };
function assetVersion() {
  const now = Date.now();
  if (now - assetVerCache.at < 60_000) return assetVerCache.v;
  const parts = [];
  for (const f of ['public/app.js', 'public/style.css']) {
    try {
      const st = fs.statSync(path.join(__dirname, f));
      parts.push(`${Math.floor(st.mtimeMs)}-${st.size}`);
    } catch {
      parts.push('0');
    }
  }
  const v = crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 10);
  assetVerCache = { at: now, v };
  return v;
}

function sendFile(res, filePath, isHead) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const isHtml = ext === '.html';

    // HTML 不缓存，同时把资源占位符替换成当前版本号
    if (isHtml) {
      let html;
      try {
        html = fs.readFileSync(filePath, 'utf8').replace(/__ASSET_V__/g, assetVersion());
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Internal Error');
      }
      const body = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(isHead ? undefined : body);
    }

    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      // 资源 URL 已带内容版本号，可放心长缓存；版本变化会自然换 URL
      'Cache-Control': 'public, max-age=31536000, immutable',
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
  <div class="brand">Github Go加速导航</div>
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

  // 全站免登录：不再做会话门禁，任何匿名请求都可访问业务接口。
  // 管理员类写操作若需要保护，由后端在具体接口内按 token 判定，不在入口统一拦截。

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

  if (route === '/api/proxy/stats' && req.method === 'GET') {
    return sendJson(res, 200, proxyRouter.stats(), 'no-store');
  }
  // 仅查询设备限流状态，不消耗额度、不计入违规；前端点击站内下载/加速链接前预检
  if (route === '/api/proxy/guard' && req.method === 'GET') {
    return sendJson(res, 200, proxyRouter.peekDownloadLimit(req, url), 'no-store');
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
    // 托管沙箱在零访问时会回收进程，定时器随之停摆；
    // 健康检查是唯一稳定会被外部调用的入口，用它做备份任务的唤醒补偿。
    backupjob.tick('health').catch(() => {});
    return sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      round: engine.state.round,
      hosts: engine.state.hosts.length,
      // 暴露运行期目录：排查「重新部署后数据回退」时，第一眼看它落在哪个路径
      dataDir: require('./lib/datadir').DATA_DIR,
      backup: backupjob.info(),
    });
  }

  if (route === '/api/refresh' && req.method === 'POST') {
    const r = engine.manualRefresh();
    return sendJson(res, r.started ? 202 : 429, r);
  }

  // 手动触发一次 AI 自动爬取（带并发保护与冷却）；也可由外部定时任务调用
  if (route === '/api/crawl' && req.method === 'POST') {
    const r = engine.manualCrawl();
    return sendJson(res, r.started ? 202 : 429, r);
  }

  // 已剔除镜像手动重新测试：每镜像每小时仅允许触发一次（服务端持久化冷却）
  if (route === '/api/host/retest' && req.method === 'POST') {
    const raw = await readBody(req, 2048);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      body = {};
    }
    const host = String(body.host || '').trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
      return sendJson(res, 400, { ok: false, reason: 'invalid_host', error: 'invalid host' });
    }
    const r = await engine.retestRemovedHost(host);
    if (r.ok) return sendJson(res, 200, r);
    if (r.reason === 'not_found') return sendJson(res, 404, r);
    if (r.reason === 'not_removed') return sendJson(res, 409, r);
    if (r.reason === 'busy') return sendJson(res, 409, r);
    if (r.reason === 'cooldown') return sendJson(res, 429, r);
    // 重新测试未通过：请求已完成，返回 200 + ok:false 及原因
    return sendJson(res, 200, r);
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
    const gate = proxyRouter.enforceDownloadLimit(req, res, url);
    if (!gate.ok) return proxyRouter.sendRateLimited(res, gate);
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
    // 只读缓存：热榜由每日 07:00 调度器刷新，任何请求参数都不能触发 GitHub 抓取
    const rawType = url.searchParams.get('type');
    const type = rawType === 'all' || rawType === 'zh' ? rawType : 'week';
    const pageSize = Math.max(1, Math.min(Number(url.searchParams.get('pageSize') || 10), 50));
    const asked = Math.max(1, Math.min(Number(url.searchParams.get('page') || 1), 1000));

    const r = await trending.get(type);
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
    // 收录成功立刻落一份备份：每日备份之间若发生重新部署，
    // 运行期目录会被清空，新收录的节点只能靠这份备份恢复。
    if (r && r.status === 'approved') backupjob.run('report').catch(() => {});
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
      const body = Buffer.isBuffer(page.body) ? page.body : Buffer.from(page.html || '', 'utf8');
      const isHtml = !page.passthrough;
      res.writeHead(200, {
        'Content-Type': isHtml ? 'text/html; charset=utf-8' : page.contentType || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        ...(isHtml
          ? {
              'X-Frame-Options': 'SAMEORIGIN',
              // 允许 https 图片/样式/字体（GitHub 静态资源在 github.githubassets.com），
              // 但仍禁止脚本执行，避免代理页变成 XSS 载体。
              'Content-Security-Policy': proxyRouter.WEB_CSP,
            }
          : {}),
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
  // 兼容「代理式」调用：部分软件会把目标写在请求行里（absolute-form），
  // 只把 /proxy 作为基地址。这里把目标转成统一的 u 参数再处理，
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
    // 历史链接可能带上平台网关的 sharecode，这里直接丢弃，不再向后传递
    sp.delete('sharecode');
    const token = sp.get('token');
    sp.delete('token');
    const rest = sp.toString();
    const target = url.pathname.slice(1) + (rest ? '?' + rest : '');
    let next = '/proxy?u=' + encodeURIComponent(target);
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
// 热榜构建已移出请求路径（由每日调度器在后台执行），这里只保留较宽的请求头超时
// 以兼容仓库文件等长耗时请求。
server.headersTimeout = 150_000;

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[server] listening on 0.0.0.0:${config.port}`);
  engine.start();
  trending.restore();

  // 热榜：每天北京时间 07:00 由调度器依次刷新 week/zh/all；
  // 错过的 07:00（进程未运行）在启动或下一次检查时按东八区自然日补跑，当天去重。
  trendingScheduler.start();

  // 每日全量备份：启动即补一次，之后每 10 分钟检查是否满 24 小时
  backupjob.start();
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
});
