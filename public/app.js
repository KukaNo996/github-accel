'use strict';

/* ================= 工具 ================= */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtSpeed(bps) {
  if (!bps || bps < 1024) return { v: '—', u: '' };
  if (bps >= 1048576) return { v: (bps / 1048576).toFixed(1), u: 'MB/s' };
  return { v: Math.round(bps / 1024), u: 'KB/s' };
}
function speedText(bps) {
  const f = fmtSpeed(bps);
  return f.u ? `${f.v} ${f.u}` : '—';
}
function fmtSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}
function relTime(iso) {
  if (!iso) return '尚未检测';
  const t = new Date(iso).getTime();
  if (!t) return '—';
  const d = Math.max(0, Date.now() - t);
  if (d < 45e3) return '刚刚';
  if (d < 36e5) return Math.round(d / 6e4) + ' 分钟前';
  if (d < 864e5) return Math.round(d / 36e5) + ' 小时前';
  return Math.round(d / 864e5) + ' 天前';
}
const LABEL = { fast: '极速', ok: '可用', slow: '低速', down: '异常', removed: '已剔除', pending: '待检测' };

/* ================= 本机偏好：置顶 + 本机测速 ================= */
const PIN_KEY = 'gha-pins';
const PROBE_KEY = 'gha-probe-v1';
const PROBE_TTL = 30 * 60 * 1000; // 本机实测结果 30 分钟内复用

function readJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}
function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    /* 隐私模式写不进去，忽略 */
  }
}

let pins = readJson(PIN_KEY, []);
let probe = readJson(PROBE_KEY, { at: 0, results: {} });

function isPinned(host) {
  return pins.includes(host);
}

function togglePin(host) {
  pins = isPinned(host) ? pins.filter((x) => x !== host) : [host, ...pins].slice(0, 6);
  writeJson(PIN_KEY, pins);
  toast(isPinned(host) ? '已置顶，生成加速链接时会排在前面' : '已取消置顶');
  renderMirrors();
  renderTop();
}

function probeFresh() {
  return Boolean(probe && probe.at && Date.now() - probe.at <= PROBE_TTL);
}

function probeOf(host) {
  if (!probeFresh()) return null;
  const r = probe.results && probe.results[host];
  return r && r.ok ? r : null;
}

let toastTimer = null;
function toast(msg, ms = 2000) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/* ================= 设备指纹与限流提示 ================= */
const DEVICE_KEY = 'gha-device-id-v1';
let cachedDeviceId = '';

function hash32(str, seed) {
  let h1 = seed >>> 0;
  let h2 = (0x9e3779b9 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function deviceSeed() {
  let seed = '';
  try {
    seed = localStorage.getItem(DEVICE_KEY) || '';
  } catch {
    /* 隐私模式可能不可读 */
  }
  if (!/^[a-f0-9]{32}$/i.test(seed)) {
    try {
      const buf = new Uint8Array(16);
      if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(buf);
      else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
      seed = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(DEVICE_KEY, seed);
    } catch {
      seed = Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32);
    }
  }
  return seed;
}

function canvasFingerprint() {
  try {
    const c = document.createElement('canvas');
    c.width = 180;
    c.height = 40;
    const ctx = c.getContext('2d');
    if (!ctx) return '';
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillStyle = '#f60';
    ctx.fillRect(0, 0, 80, 20);
    ctx.fillStyle = '#069';
    ctx.fillText('GithubGo-device-fp', 2, 15);
    ctx.strokeStyle = 'rgba(102,204,0,0.7)';
    ctx.beginPath();
    ctx.arc(40, 20, 12, 0, Math.PI * 2);
    ctx.stroke();
    return c.toDataURL();
  } catch {
    return '';
  }
}

/** 稳定设备指纹：localStorage 随机种子 + 浏览器特征哈希；只上传最终哈希，不上传原始特征 */
function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  const scr = window.screen || {};
  const nav = navigator || {};
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    /* 忽略 */
  }
  const featureRaw = [
    nav.userAgent || '',
    nav.language || '',
    Array.isArray(nav.languages) ? nav.languages.join(',') : '',
    tz,
    `${scr.width || 0}x${scr.height || 0}x${scr.colorDepth || 0}`,
    String(window.devicePixelRatio || 1),
    String(nav.hardwareConcurrency || 0),
    String(nav.platform || ''),
    String(new Date().getTimezoneOffset()),
    canvasFingerprint(),
  ].join('|');
  const featureHash = hash32(featureRaw, 0x1234567);
  cachedDeviceId = hash32(deviceSeed() + '|' + featureHash, 0x9e3779b9);
  return cachedDeviceId;
}

function isSameOriginUrl(url) {
  try {
    return new URL(url, location.origin).origin === location.origin;
  } catch {
    return false;
  }
}

function isStationAccelUrl(url) {
  try {
    const u = new URL(url, location.origin);
    if (u.origin !== location.origin) return false;
    return /^\/(proxy|web|api\/repo\/download)(\/|\?|$)/.test(u.pathname);
  } catch {
    return false;
  }
}

/** 仅给站内下载/加速地址追加 did 参数；外部直链保持原样，不影响直接下载 */
function withDeviceId(url) {
  if (!isStationAccelUrl(url)) return url;
  try {
    const u = new URL(url, location.origin);
    if (!u.searchParams.get('did')) u.searchParams.set('did', getDeviceId());
    return u.origin === location.origin ? u.pathname + u.search + u.hash : u.toString();
  } catch {
    return url;
  }
}

let rateLimitTimer = null;
let rateLimitExpiresAt = 0;
let rateLimitBlocked = false;

function renderRateLimitNotice() {
  const mask = $('#rateLimitMask');
  if (!mask) return 0;
  const left = Math.max(0, Math.ceil((rateLimitExpiresAt - Date.now()) / 1000));
  const desc = $('#rateLimitDesc');
  const count = $('#rateLimitCount');
  if (desc) {
    desc.textContent = rateLimitBlocked
      ? `当前设备多次超出下载/加速请求限制，已被暂时限制，请 ${left} 秒后重试。`
      : `下载/加速请求过于频繁，请 ${left} 秒后重试。`;
  }
  if (count) count.textContent = left > 0 ? `剩余等待时间：${left} 秒` : '限制已解除，可以重试';
  return left;
}

function showRateLimitNotice(info = {}, res) {
  const mask = $('#rateLimitMask');
  if (!mask) {
    toast(info.error || `请求过于频繁，请 ${Math.max(1, Number(info.retryAfterSec) || 60)} 秒后重试`, 5000);
    return;
  }
  const headerRetry =
    res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : '';
  const retrySec = Math.max(1, Number(info.retryAfterSec || info.retryAfter || headerRetry || 60) || 60);
  rateLimitBlocked = Boolean(info.blocked || info.code === 'DEVICE_BLOCKED');
  rateLimitExpiresAt = Date.now() + retrySec * 1000;
  const title = $('#rateLimitTitle');
  if (title) title.textContent = rateLimitBlocked ? '访问已被暂时限制' : '请求过于频繁';
  renderRateLimitNotice();
  mask.hidden = false;
  document.documentElement.classList.add('ratelimit-open');
  clearInterval(rateLimitTimer);
  rateLimitTimer = setInterval(() => {
    const left = renderRateLimitNotice();
    if (left <= 0) {
      clearInterval(rateLimitTimer);
      rateLimitTimer = null;
      setTimeout(() => {
        if (!mask.hidden && Date.now() >= rateLimitExpiresAt) closeRateLimitNotice();
      }, 1400);
    }
  }, 1000);
}

function closeRateLimitNotice() {
  const mask = $('#rateLimitMask');
  if (mask) mask.hidden = true;
  document.documentElement.classList.remove('ratelimit-open');
  clearInterval(rateLimitTimer);
  rateLimitTimer = null;
}

async function deviceFetch(url, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (isSameOriginUrl(url)) headers.set('X-Device-Id', getDeviceId());
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 429) {
    let body = {};
    try {
      body = await res.clone().json();
    } catch {
      /* 非 JSON 的 429 响应 */
    }
    showRateLimitNotice(body, res);
  }
  return res;
}

/**
 * 新窗口加载过渡文档：直接写进 window.open('', '_blank') 的同源 about:blank。
 * 零额外请求、零 history 记录；浏览器会一直显示这份文档，直到目标页面响应提交，
 * 目标提交后旧文档随之销毁，无需定时器或 load 监听做清理。
 * 不含任何用户可控字符串，只从 opener 读取白名单主题。
 */
function launchLoadingDocument() {
  const theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>正在打开目标页面 · Github Go加速导航</title>
<style>
:root{--bg:#0d1117;--card:#161b22;--border:#30363d;--text:#e6edf3;--muted:#8b949e;--accent:#58a6ff;--ok:#3fb950}
html[data-theme="light"]{--bg:#ffffff;--card:#ffffff;--border:#d0d7de;--text:#1f2328;--muted:#59636e;--accent:#0969da;--ok:#1a7f37}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans","PingFang SC","Microsoft YaHei",Arial,sans-serif}
.card{width:min(340px,100%);padding:26px 24px 22px;border:1px solid var(--border);border-radius:16px;background:var(--card);box-shadow:0 16px 40px rgba(1,4,9,.35);text-align:center}
.brand{display:flex;align-items:center;justify-content:center;gap:8px;color:var(--text);font-size:13px;font-weight:650;margin-bottom:20px}
.brand svg{width:22px;height:22px;flex:none}
.row{display:flex;align-items:center;justify-content:center;gap:9px;font-size:14px;font-weight:600}
.spinner{width:18px;height:18px;border:2px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spin .75s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.hint{margin:10px 0 0;font-size:12px;line-height:1.6;color:var(--muted)}
.track{height:2px;margin-top:20px;border-radius:2px;background:var(--border);overflow:hidden}
.track i{display:block;width:100%;height:100%;background:linear-gradient(90deg,transparent,var(--accent),var(--ok),transparent);background-size:200% 100%;animation:slide 1.4s linear infinite}
@keyframes slide{0%{background-position:100% 0}100%{background-position:-100% 0}}
@media (prefers-reduced-motion:reduce){.spinner{animation:none;border-color:var(--accent)}.track i{animation:none;background:var(--accent);opacity:.65}}
</style></head>
<body><div class="card">
<div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M9.5 10v12" stroke="currentColor" stroke-width="3" stroke-linecap="round" opacity=".5"/><circle cx="9.5" cy="9.6" r="3.4" fill="#3fb950"/><circle cx="9.5" cy="22.4" r="3.4" fill="currentColor" opacity=".42"/><path d="M9.5 16h5.6" stroke="#3fb950" stroke-width="3" stroke-linecap="round"/><path d="M18.6 11.4l6 4.6-6 4.6z" fill="currentColor"/></svg>Github Go加速导航</div>
<div class="row" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span>正在打开目标页面</div>
<p class="hint">加速通道正在连接，加载完成后会自动进入目标页面，请稍候…</p>
<div class="track" aria-hidden="true"><i></i></div>
</div></body></html>`;
}

async function openStationLink(url) {
  if (!isStationAccelUrl(url)) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  if (rateLimitExpiresAt > Date.now() && rateLimitBlocked) {
    showRateLimitNotice({
      blocked: true,
      code: 'DEVICE_BLOCKED',
      retryAfterSec: Math.ceil((rateLimitExpiresAt - Date.now()) / 1000),
    });
    return;
  }
  const target = withDeviceId(url);
  let absTarget = target;
  try {
    absTarget = new URL(target, location.origin).toString();
  } catch {
    /* 保留原值 */
  }
  // 同步开新窗口并写入加载态，再立即 replace 到目标地址（不留多余 history、不额外等待预检）。
  // 目标页响应到达前浏览器持续显示加载态；响应提交后加载文档自动销毁。
  let win = null;
  try {
    win = window.open('', '_blank');
    if (win) {
      try {
        win.document.open();
        win.document.write(launchLoadingDocument());
        win.document.close();
        // 同源 about:blank 允许把地址栏同步成真实目标，避免加载期间显示站点首页地址；
        // replaceState 不发起请求，随后 replace 也只保留一条 history 记录
        try {
          win.history.replaceState(null, '', absTarget);
        } catch {
          /* 浏览器不支持时由 location.replace 决定地址栏 */
        }
        win.opener = null;
        win.location.replace(absTarget);
      } catch {
        // 过渡页写入或导航被浏览器策略阻止：关闭残窗并兜底直达目标
        try {
          win.close();
        } catch {
          /* 忽略 */
        }
        win = window.open(absTarget, '_blank', 'noopener');
        if (win) win.opener = null;
      }
    }
  } catch {
    win = null;
  }
  // 限流预检并行进行：命中限流时关闭刚打开的窗口并弹出提示；正常放行则不再干预
  let allowed = true;
  let info = null;
  try {
    const g = await deviceFetch('/api/proxy/guard', { cache: 'no-store' });
    if (g.status === 429) {
      allowed = false; // deviceFetch 已弹出限流提示
    } else {
      const j = await g.json();
      if (j && j.ok && j.allowed === false) {
        allowed = false;
        info = j;
      }
    }
  } catch {
    /* 预检失败时放行，由实际请求的 429 兜底 */
  }
  if (!allowed) {
    if (win) {
      try {
        win.close();
      } catch {
        /* 忽略 */
      }
    }
    if (info) showRateLimitNotice(info);
  }
}

(function initRateLimitNotice() {
  const mask = $('#rateLimitMask');
  if (!mask) return;
  const close = $('#rateLimitClose');
  const ok = $('#rateLimitOk');
  if (close) close.addEventListener('click', closeRateLimitNotice);
  if (ok) ok.addEventListener('click', closeRateLimitNotice);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) closeRateLimitNotice();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !mask.hidden) closeRateLimitNotice();
  });
})();

async function copy(text, okMsg = '已复制') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;top:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    toast(okMsg);
  } catch {
    toast('复制失败，请长按手动复制');
  }
}

/* ================= 状态 ================= */
const S = {
  data: null,
  filter: 'all',
  sort: 'speed',
  query: '',
  view: 'accel',
  busy: false,
};

/* ================= 主题 ================= */
(function initTheme() {
  const saved = localStorage.getItem('gha-theme');
  const theme = saved || 'dark';
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'light' ? '#f2f5fa' : '#0a0c11';
})();

$('#themeBtn').addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme;
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('gha-theme', next);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = next === 'light' ? '#f2f5fa' : '#0a0c11';
});

/* ================= 赞赏码 ================= */
(function initReward() {
  const mask = $('#rewardMask');
  const openBtn = $('#coffeeBtn');
  const closeBtn = $('#rewardClose');
  if (!mask || !openBtn || !closeBtn) return;

  let lastFocus = null;

  const open = () => {
    lastFocus = document.activeElement;
    mask.hidden = false;
    document.documentElement.classList.add('reward-open');
    closeBtn.focus({ preventScroll: true });
  };

  const close = () => {
    if (mask.hidden) return;
    mask.hidden = true;
    document.documentElement.classList.remove('reward-open');
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
  };

  openBtn.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  // 弹窗内焦点循环，避免 Tab 跑到背景页面
  mask.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const focusables = mask.querySelectorAll('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])');
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
})();

/* ================= 视图切换 ================= */
function switchView(view) {
  if (!view) return;
  const changed = S.view !== view;
  S.view = view;
  $$('.view').forEach((v) => (v.hidden = v.id !== 'view-' + view));
  $$('.dock-btn, .topnav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));

  const mb = $('#moreBtn');
  const mm = $('#moreMenu');
  if (mb && mm) {
    const inMore = ['report', 'check', 'status', 'monitor', 'tools', 'about'].includes(view);
    mb.classList.toggle('active', inMore);
    $$('#moreMenu [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    mm.hidden = true;
    mb.setAttribute('aria-expanded', 'false');
  }

  const dmb = $('#dockMoreBtn');
  if (dmb) {
    dmb.classList.toggle('active', ['guide', 'monitor', 'report', 'check', 'status', 'tools', 'about'].includes(view));
    const ds = $('#dockSheet');
    if (ds) ds.hidden = true;
    dmb.setAttribute('aria-expanded', 'false');
  }
  // 网页加速是全屏浏览区域，离开该视图时恢复站点页脚
  if (view !== 'repo') document.documentElement.classList.remove('web-mode');
  // 路由动画只在说明页可见时运行，避免首屏与页面切换时占用主线程
  const routeSvg = $('.route-svg');
  if (routeSvg) {
    try {
      if (view === 'guide') routeSvg.unpauseAnimations();
      else routeSvg.pauseAnimations();
    } catch {
      /* 不支持时忽略 */
    }
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
  if (view === 'rank' && !rankLoaded[rankTab] && !(rankInFlight && rankInFlight.tab === rankTab && rankInFlight.page === 1)) {
    loadRank(rankTab, 1);
  }
  if (view === 'report' && changed) {
    loadQuota();
    loadReports();
  }
  // 服务状态页没有自动刷新，重复点击当前导航时仍手动刷新一次
  if (view === 'status') loadStatus();
  if (view === 'check' && changed) loadNcStats();
  if (view === 'monitor' && changed) loadMonitor();
  syncMonitorTimer();
}

/* ================= 代理监控 ================= */
let monTimer = null;

const MON_ICON_WEB =
  '<svg viewBox="0 0 24 24" width="15" height="15"><circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M4.5 12h15M12 4.5c2 2 3 4.5 3 7.5s-1 5.5-3 7.5c-2-2-3-4.5-3-7.5s1-5.5 3-7.5z" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
const MON_ICON_FILE =
  '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M7 3h7l4 4v14H7z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M14 3v4h4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 11v6M9.5 14.5L12 17l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function monRate(ok, total) {
  return total ? Math.round((ok / total) * 1000) / 10 : 0;
}

function renderMonitor(health, stats, logs) {
  const t = (stats && stats.totals) || {};
  const lat = (stats && stats.latency) || {};
  const kbox = $('#monKpis');
  if (kbox) {
    const kpis = [
      ['总请求', t.total || 0],
      ['成功率', monRate(t.ok, t.total) + '%'],
      ['P95 延迟', (lat.p95Ms || 0) + ' ms'],
      ['传输流量', fmtSize(t.bytes || 0)],
      ['重试次数', t.retries || 0],
      ['熔断次数', t.circuits || 0],
    ];
    kbox.innerHTML = kpis
      .map(([k, v]) => `<div class="mon-kpi"><span>${k}</span><b>${v}</b></div>`)
      .join('');
  }

  const hbox = $('#monHealth');
  if (hbox) {
    const web = (health && health.web) || {};
    const file = (health && health.file) || {};
    const circuits = (health && health.circuits) || [];
    hbox.innerHTML =
      `<div class="mon-health-row"><span class="mon-ico web">${MON_ICON_WEB}</span><div class="mon-main"><div class="mon-line"><span>网页加速</span><b>${
        web.available || 0
      }</b></div><small>极速 ${web.fast || 0} · 可用 ${web.ok || 0} · 低速 ${web.slow || 0}</small></div></div>` +
      `<div class="mon-health-row"><span class="mon-ico file">${MON_ICON_FILE}</span><div class="mon-main"><div class="mon-line"><span>文件加速</span><b>${
        file.available || 0
      }</b></div><small>极速 ${file.fast || 0} · 可用 ${file.ok || 0} · 低速 ${file.slow || 0}</small></div></div>` +
      (circuits.length
        ? circuits
            .map(
              (c) =>
                `<div class="mon-circuit"><code>${esc(c.host)}</code><span>${esc(c.lastError || '')}</span></div>`
            )
            .join('')
        : '') +
      `<div class="mon-foot"><span>熔断 ${circuits.length} 个</span><span>引擎数据 ${
        health && health.engineUpdatedAt ? relTime(health.engineUpdatedAt) : '未知'
      }</span></div>`;
  }

  const tbox = $('#monTypes');
  if (tbox) {
    const bt = (stats && stats.byType) || {};
    const row = (label, v, cls) => {
      const d = v || {};
      const total = d.total || 0;
      const ok = d.ok || 0;
      const avg = total ? Math.round((d.ms || 0) / total) : 0;
      const pct = total ? Math.round((ok / total) * 100) : 0;
      return (
        `<div class="mon-type-row"><span class="mon-ico ${cls}">${
          cls === 'file' ? MON_ICON_FILE : MON_ICON_WEB
        }</span><div class="mon-main"><div class="mon-line"><span>${label}</span><b>${avg} ms</b></div><small>${total} 次 · 成功 ${ok} · 失败 ${
          d.fail || 0
        }</small></div></div>` +
        `<div class="mon-bar ${cls}"><i style="width:${pct}%"></i></div>`
      );
    };
    tbox.innerHTML =
      row('网页', bt.web, 'web') +
      row('文件', bt.file, 'file') +
      '<div class="mon-hint">数据为当前进程内统计，重启后归零。</div>';
  }

  const hb = $('#monHosts');
  if (hb) {
    const hosts = (stats && stats.byHost) || [];
    hb.innerHTML = hosts.length
      ? `<thead><tr><th>镜像</th><th>请求</th><th>成功</th><th>失败</th><th>平均耗时</th></tr></thead><tbody>${hosts
          .map(
            (h) =>
              `<tr><td><code>${esc(h.host)}</code></td><td>${h.total}</td><td>${h.ok}</td><td>${h.fail}</td><td>${h.avgMs} ms</td></tr>`
          )
          .join('')}</tbody>`
      : '<tbody><tr><td class="mon-empty">暂无请求记录</td></tr></tbody>';
  }

  const lbox = $('#monLogs');
  if (lbox) {
    const items = (logs && logs.items) || [];
    if (logs && logs.ok === false) {
      lbox.innerHTML = `<div class="mon-empty">${esc(logs.error || '日志不可用')}</div>`;
    } else if (!items.length) {
      lbox.innerHTML = '<div class="mon-empty">暂无日志，访问一次 /p 后即可看到记录</div>';
    } else {
      lbox.innerHTML = items
        .slice()
        .reverse()
        .map((x) => {
          const d = new Date(x.at);
          const time = Number.isNaN(d.getTime())
            ? '—'
            : d.toLocaleTimeString('zh-CN', { hour12: false });
          return `<div class="mon-log"><span class="ml-time">${time}</span><span class="ml-type">${
            x.type === 'file' ? '文件' : '网页'
          }</span><span class="ml-target" title="${esc(x.target)}">${esc(x.target)}</span><span class="ml-host">${esc(
            x.host || '—'
          )}</span><span class="ml-ms">${x.ms} ms</span><span class="ml-status ${
            x.ok ? 'ok' : 'fail'
          }">${x.ok ? '成功' : '失败'}</span></div>`;
        })
        .join('');
    }
    const cnt = $('#monLogCount');
    if (cnt) cnt.textContent = items.length ? `最近 ${items.length} 条` : '';
  }

  const upd = $('#monUpdated');
  if (upd) upd.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

async function loadMonitor() {
  const upd = $('#monUpdated');
  if (upd) upd.textContent = '正在刷新…';
  try {
    const [h, s, l] = await Promise.all([
      fetch('/api/proxy/health', { cache: 'no-store' }).then((r) => r.json()),
      fetch('/api/proxy/stats', { cache: 'no-store' }).then((r) => r.json()),
      fetch('/api/proxy/logs?limit=50', { cache: 'no-store' }).then((r) => r.json()),
    ]);
    renderMonitor(h, s, l);
  } catch (e) {
    if (upd) upd.textContent = '读取失败：' + (e.message || '网络错误');
  }
}

function stopMonitorTimer() {
  if (monTimer) {
    clearInterval(monTimer);
    monTimer = null;
  }
}

function syncMonitorTimer() {
  stopMonitorTimer();
  const auto = $('#monAuto');
  if (S.view === 'monitor' && (!auto || auto.checked)) {
    monTimer = setInterval(() => {
      if (document.visibilityState === 'visible') loadMonitor();
    }, 10000);
  }
}

$('#monRefresh')?.addEventListener('click', loadMonitor);
$('#monAuto')?.addEventListener('change', syncMonitorTimer);

$$('.dock-btn, .topnav-btn, [data-guide-entry], #moreMenu [data-view], #dockSheet [data-view]').forEach((b) =>
  b.addEventListener('click', () => switchView(b.dataset.view))
);

/* 移动端「更多」面板 */
const dockMoreBtn = $('#dockMoreBtn');
const dockSheet = $('#dockSheet');
if (dockMoreBtn && dockSheet) {
  dockMoreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dockSheet.hidden = !dockSheet.hidden;
    dockMoreBtn.setAttribute('aria-expanded', String(!dockSheet.hidden));
  });
  document.addEventListener('click', (e) => {
    if (!dockSheet.hidden && !e.target.closest('.dock-sheet') && !e.target.closest('#dockMoreBtn')) {
      dockSheet.hidden = true;
      dockMoreBtn.setAttribute('aria-expanded', 'false');
    }
  });
  $$('#dockSheet [data-view]').forEach((b) =>
    b.addEventListener('click', () => {
      dockSheet.hidden = true;
      dockMoreBtn.setAttribute('aria-expanded', 'false');
    })
  );
}

/* 顶栏「更多」菜单 */
const moreBtn = $('#moreBtn');
const moreMenu = $('#moreMenu');
if (moreBtn && moreMenu) {
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    moreMenu.hidden = !moreMenu.hidden;
    moreBtn.setAttribute('aria-expanded', String(!moreMenu.hidden));
  });
  document.addEventListener('click', (e) => {
    if (!moreMenu.hidden && !e.target.closest('.topnav-more')) {
      moreMenu.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !moreMenu.hidden) {
      moreMenu.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
    }
  });
}

/* ================= 代理路由说明 ================= */

/**
 * 代理地址的唯一构造入口：href、展示文本、复制内容都走这里，
 * 避免同一地址出现不同参数顺序或不同前缀。
 * 返回值是站内相对路径（供链接与展示），需要绝对地址时再拼 location.origin。
 */
function proxyGuidePath(target, mode) {
  const q = new URLSearchParams();
  if (target) q.set('u', target);
  if (mode) q.set('mode', mode);
  return '/proxy?' + q.toString();
}

function proxyGuideUrl(target, mode) {
  return location.origin + proxyGuidePath(target, mode);
}

function proxyGuideUrlBase() {
  return location.origin + '/proxy';
}

/** 登录状态变化后重建页面上所有代理链接 */
function rebuildProxyLinks() {
  const signed = true; // 全站免登录，地址始终可见
  const baseUrl = proxyGuideUrlBase();

  const locked = $('#proxyLocked');
  const row = $('#proxyAddressRow');
  const hint = $('#proxyHint');
  if (locked) locked.hidden = signed;
  if (row) row.hidden = !signed;
  if (hint) hint.hidden = !signed;

  const baseEl = $('#proxyBase');
  if (baseEl) baseEl.textContent = signed ? baseUrl : '/proxy';

  $$('.guide-code[data-target]').forEach((a) => {
    const mode = a.dataset.mode || '';
    const target = a.dataset.target;
    const path = proxyGuidePath(target, mode);
    a.setAttribute('href', withDeviceId(path));
    // 展示用明文目标，便于阅读；实际链接保持 URL 编码，二者参数顺序一致
    a.textContent = signed ? path.split(encodeURIComponent(target)).join(target) : '登录后可查看专属地址';
  });

  if (hint) {
    const qs = baseUrl.includes('?') ? '&' : '?';
    hint.innerHTML =
      `在末尾追加 <code>${qs}u=目标地址</code> 即可使用，无需登录。` +
      `网页请求返回重写后的页面；文件请求默认 302 到最优镜像，再加 <code>&amp;mode=stream</code> 则由服务端转发，失败时自动切换镜像。`;
  }
}

(function initGuide() {
  rebuildProxyLinks();

  const copyBtn = $('#proxyCopy');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      copy(proxyGuideUrlBase(), '路由地址已复制');
    });
  }

  $$('[data-guide-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.guide-card');
      const link = card && card.querySelector('.guide-code');
      const href = link && link.getAttribute('href');
      copy(href ? new URL(href, location.origin).toString() : fullUrl, '链接已复制');
    });
  });

  // 站内 /proxy 指南链接点击前先预检设备限流，被封禁/超限时弹提示而不是直接打开 429 页面
  $$('.guide-code[data-target]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openStationLink(a.getAttribute('href') || proxyGuidePath(a.dataset.target, a.dataset.mode || ''));
    });
  });

  const routeSvg = $('.route-svg');
  if (routeSvg) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || S.view !== 'guide') {
      try {
        routeSvg.pauseAnimations();
      } catch {
        /* 不支持时保持静态 */
      }
    }
  }
})();
$$('[data-goto]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.goto)));

/* ================= 数据拉取 ================= */
let offline = false;
let retryTimer = null;

function setOffline(on) {
  if (offline === on) return;
  offline = on;
  const bar = $('#offlineBar');
  if (bar) bar.hidden = !on;
}

/** 断线后自动重连，不必等下一个 20 秒轮询 */
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    await loadState(true);
  }, 4000);
}

async function loadState(silent) {
  if (document.visibilityState === 'hidden') return;
  if (loadState.promise) return loadState.promise;

  loadState.promise = (async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (res.status === 401) return; // 免登录部署下不会出现登录态，401 视为无数据而非离线
      if (!res.ok) throw new Error('HTTP ' + res.status);
      S.data = await res.json();
      setOffline(false);
      render();
    } catch (e) {
      setOffline(true);
      scheduleRetry();
      if (!silent) toast('暂时连不上服务器，正在重试…');
    }
  })();

  try {
    return await loadState.promise;
  } finally {
    loadState.promise = null;
  }
}

/* ================= 渲染 ================= */
function render() {
  const d = S.data;
  if (!d) return;

  const st = d.stats;
  $('#statActive').textContent = st.active;
  $('#statSpeed').textContent = speedText(st.avgSpeedBps);
  $('#statLatency').textContent = st.avgLatencyMs ? st.avgLatencyMs + ' ms' : '—';
  $('#statFast').textContent = st.fast;
  $('#statRemoved').textContent = st.removed;
  // 滚动复检进度：数据始终按批刷新，这里如实展示「本轮已覆盖 x/y」
  const sh = d.shard;
  const cover = sh && sh.total ? ` · 滚动复检 ${sh.testedInCycle}/${sh.total}` : '';
  $('#heroTime').textContent = (d.updatedAt ? '更新于 ' + relTime(d.updatedAt) : '首次检测中') + cover;

  renderTools();

  const running = d.progress && d.progress.running;
  $('#refreshBtn').classList.toggle('spinning', !!running);
  $('#liveLabel').innerHTML = running
    ? '<i class="live-dot"></i><em>检测中…</em>'
    : '<i class="live-dot"></i><em>镜像实时监测</em>';

  const total = running ? Math.max(Number(d.progress.total) || 0, 0) : 0;
  const done = total ? Math.min(Math.max(Number(d.progress.done) || 0, 0), total) : 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const heroProgress = $('#heroProgress');
  heroProgress.hidden = !total;
  heroProgress.setAttribute('aria-valuenow', String(pct));
  $('#heroProgressFill').style.width = pct + '%';

  if (running) {
    $('#heroSub').textContent = `正在检测 ${d.progress.done}/${d.progress.total} 个镜像…`;
  } else if (st.healthy) {
    $('#heroSub').textContent = `${st.healthy} 个镜像通过实测校验 · 平均延迟 ${st.avgLatencyMs || '—'} ms`;
  } else {
    $('#heroSub').textContent = '等待首次检测结果…';
  }

  // 页脚已移除：不再渲染运行计数（保留空判断，避免老缓存页面报错）
  const ct = $('#cloudText');
  if (ct) ct.textContent = `${st.total} 个镜像在册`;

  renderFilters();
  renderMirrors();
  renderTop();
  renderContrib();
  renderCrawl(d);
}

/** 镜像健康矩阵：按状态分行，一格一个镜像，行内按速度排序 */
const CONTRIB_ROWS = [
  { key: 'fast', label: '极速' },
  { key: 'ok', label: '可用' },
  { key: 'slow', label: '低速' },
  { key: 'down', label: '异常' },
  { key: 'pending', label: '待检测' },
  { key: 'removed', label: '已剔除' },
];

function renderContrib() {
  const el = $('#contrib');
  if (!el || !S.data) return;

  // 工具站不参与健康矩阵，矩阵只反映镜像可用性
  const hosts = S.data.hosts.filter((h) => !isTool(h));
  const byStatus = new Map();
  for (const h of hosts) {
    if (!byStatus.has(h.status)) byStatus.set(h.status, []);
    byStatus.get(h.status).push(h);
  }

  const healthy = hosts.filter((h) => h.status === 'fast' || h.status === 'ok').length;
  const sum = $('#contribSum');
  if (sum) sum.textContent = `${healthy} / ${hosts.length} 健康`;

  el.innerHTML = CONTRIB_ROWS.map((row) => {
    const list = (byStatus.get(row.key) || []).sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0));
    if (!list.length) return '';
    const cells = list
      .map(
        (h) =>
          `<button type="button" class="cell" data-s="${h.status}" data-host="${esc(h.host)}" aria-label="${esc(
            h.host
          )} ${row.label}"></button>`
      )
      .join('');
    return `<div class="crow">
        <span class="crow-label"><i data-s="${row.key}"></i>${row.label}</span>
        <span class="crow-cells">${cells}</span>
        <span class="crow-num">${list.length}</span>
      </div>`;
  }).join('');
}

/** 工具站：首页只放前 4 个，独立页面展示全部，点击直接打开站点 */
function renderTools() {
  const head = $('#toolsHead');
  const box = $('#toolList');
  const grid = $('#toolGrid');
  if (!head || !box) return;

  const tools = (S.data.hosts || [])
    .filter((h) => isTool(h) && h.status !== 'removed')
    .sort((a, b) => (b.okChecks / (b.checks || 1)) - (a.okChecks / (a.checks || 1)));

  const LABEL = { fast: '极速', ok: '可用', slow: '偏慢', down: '异常' };
  const card = (h) => `<a class="tool-item" href="${esc(h.baseUrl)}" target="_blank" rel="noopener">
        <span class="tool-main">
          <span class="tool-name">${esc(h.name || h.host)}<em>${esc(h.host)}</em></span>
          <span class="tool-desc">提供页面转发、Clone 或文件加速入口，不计入镜像排名</span>
        </span>
        <span class="tool-state" data-s="${h.status}">${LABEL[h.status] || h.status}</span>
        <span class="tool-go">打开 ↗</span>
      </a>`;

  if (grid) grid.innerHTML = tools.map(card).join('');

  if (!tools.length) {
    head.hidden = true;
    box.hidden = true;
    box.innerHTML = '';
    return;
  }

  head.hidden = false;
  box.hidden = false;
  // 首页只展示前 4 个，完整列表在「全部工具站」页面
  box.innerHTML = tools.slice(0, 4).map(card).join('');
}

/** 点按方格 → 下方说明行显示该镜像当前状态 */
function bindContrib() {
  const el = $('#contrib');
  const cap = $('#contribCap');
  if (!el || !cap || el.dataset.bound) return;
  el.dataset.bound = '1';

  const show = (cell) => {
    const host = cell && cell.dataset.host;
    if (!host || !S.data) return;
    const h = S.data.hosts.find((x) => x.host === host);
    if (!h) return;
    const parts = [esc(h.host), LABEL[h.status] || h.status];
    // speedText() 返回的是字符串（如「1.4 MB/s」或「—」），不能再取 .v/.u
    if (h.status !== 'removed' && h.speedBps >= 1024) parts.push(speedText(h.speedBps));
    if (h.latencyMs) parts.push(`${h.latencyMs} ms`);
    if (h.status === 'removed') parts.push(h.removedReason || '已从目录移除');
    else if (h.lastCheckedAt) parts.push(relTime(h.lastCheckedAt) + '检测');
    cap.innerHTML = parts.join(' · ');
    cap.classList.add('on');
  };

  el.addEventListener('click', (e) => {
    const cell = e.target.closest('.cell');
    if (cell) show(cell);
  });
  el.addEventListener('pointerover', (e) => {
    const cell = e.target.closest('.cell');
    if (cell) show(cell);
  });
  el.addEventListener('pointerleave', () => {
    cap.classList.remove('on');
    cap.textContent = '一格代表一个镜像，点按查看当前状态';
  });
}

function activeHosts() {
  if (!S.data) return [];
  return S.data.hosts.filter((h) => h.status !== 'removed' && h.status !== 'pending');
}

function renderTop() {
  const list = activeHosts()
    .filter((h) => (h.kind === 'download' || h.kind === 'both') && (h.status === 'fast' || h.status === 'ok'))
    .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
    .slice(0, 6);

  const el = $('#topMirrors');
  if (!list.length) {
    el.innerHTML = `<div class="skel"></div><div class="skel"></div><div class="skel"></div>`;
    return;
  }

  el.innerHTML = list
    .map(
      (h, i) => `
    <div class="top-item" style="animation-delay:${i * 40}ms">
      <span class="rank">${i + 1}</span>
      <div class="t-main">
        <div class="t-name"><span class="dot" data-s="${h.status}"></span><span class="t-host">${esc(h.host)}</span></div>
        <div class="t-meta">${h.latencyMs} ms · 成功率 ${rate(h)}%</div>
      </div>
      <span class="t-speed">${speedText(h.speedBps)}</span>
      <button class="mini-btn" data-copy-prefix="${esc(h.baseUrl)}">复制</button>
    </div>`
    )
    .join('');

  $$('[data-copy-prefix]', el).forEach((b) =>
    b.addEventListener('click', () => copy(b.dataset.copyPrefix, '已复制加速前缀'))
  );
}

const isTool = (h) => h.kind === 'portal';

function rate(h) {
  if (!h.checks) return 0;
  return Math.round((h.okChecks / h.checks) * 100);
}

function renderFilters() {
  const hosts = S.data.hosts;
  const active = hosts.filter((h) => h.status !== 'removed');
  const mirror = active.filter((h) => !isTool(h));
  const counts = {
    all: mirror.length,
    tool: active.filter(isTool).length,
    healthy: mirror.filter((h) => h.status === 'fast' || h.status === 'ok').length,
    fast: mirror.filter((h) => h.status === 'fast').length,
    web: mirror.filter((h) => h.webOk).length,
    down: mirror.filter((h) => h.status === 'down' || h.status === 'slow').length,
    removed: hosts.filter((h) => h.status === 'removed').length,
  };
  $$('#filters .filter').forEach((f) => {
    const c = f.querySelector('span');
    if (c) c.textContent = counts[f.dataset.filter] ?? 0;
  });
}

function filteredHosts() {
  let list = S.data.hosts.slice();
  const f = S.filter;
  if (f === 'removed') list = list.filter((h) => h.status === 'removed');
  else if (f === 'tool') list = list.filter((h) => h.status !== 'removed' && isTool(h));
  else {
    // 工具站只在「工具站」分类里出现，避免和镜像混排
    list = list.filter((h) => h.status !== 'removed' && !isTool(h));
    if (f === 'healthy') list = list.filter((h) => h.status === 'fast' || h.status === 'ok');
    if (f === 'fast') list = list.filter((h) => h.status === 'fast');
    if (f === 'web') list = list.filter((h) => h.webOk || h.kind === 'portal');
    if (f === 'down') list = list.filter((h) => h.status === 'down' || h.status === 'slow');
  }
  if (S.query) list = list.filter((h) => h.host.includes(S.query) || (h.name || '').toLowerCase().includes(S.query));

  const sorters = {
    local: (a, b) => {
      const pa = probeOf(a.host);
      const pb = probeOf(b.host);
      return (pb ? pb.bps || 0 : -1) - (pa ? pa.bps || 0 : -1) || (a.latencyMs || 9e9) - (b.latencyMs || 9e9);
    },
    speed: (a, b) => (b.speedBps || 0) - (a.speedBps || 0),
    latency: (a, b) => (a.latencyMs || 9e9) - (b.latencyMs || 9e9),
    recent: (a, b) => new Date(b.lastCheckedAt || 0) - new Date(a.lastCheckedAt || 0),
  };
  const sorter = sorters[S.sort] || sorters.speed;
  return list.sort((a, b) => (isPinned(b.host) ? 1 : 0) - (isPinned(a.host) ? 1 : 0) || sorter(a, b));
}

function maxSpeed() {
  const m = Math.max(...S.data.hosts.map((h) => h.speedBps || 0), 1);
  return Math.max(m, 2 * 1048576);
}

/* ================= 已剔除镜像重新测试 ================= */
const retestBusy = new Set();
let sheetHost = null;

function retestCooldownMs() {
  const v = S.data && S.data.manualRetestCooldownMs;
  return Number.isFinite(v) && v > 0 ? v : 60 * 60 * 1000;
}

function retestWaitMs(h) {
  if (!h || h.status !== 'removed' || !h.lastManualRetestAt) return 0;
  const last = new Date(h.lastManualRetestAt).getTime();
  if (!last) return 0;
  return Math.max(0, last + retestCooldownMs() - Date.now());
}

function fmtRetestWait(ms) {
  const min = Math.max(1, Math.ceil(ms / 60000));
  if (min >= 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  }
  return `${min} 分钟`;
}

function fmtRetestWaitShort(ms) {
  const min = Math.max(1, Math.ceil(ms / 60000));
  return min >= 60 ? `${Math.ceil(min / 60)}小时` : `${min}分`;
}

function retestButtonState(h) {
  if (retestBusy.has(h.host)) {
    return { busy: true, waitMs: 0, disabled: true, text: '测试中…', title: '正在重新测试' };
  }
  const waitMs = retestWaitMs(h);
  if (waitMs > 0) {
    return {
      busy: false,
      waitMs,
      disabled: true,
      text: `重新测试 · ${fmtRetestWaitShort(waitMs)}`,
      title: `冷却中，约 ${fmtRetestWait(waitMs)}后可再次重新测试`,
    };
  }
  return {
    busy: false,
    waitMs: 0,
    disabled: false,
    text: '重新测试',
    title: '完整检测该镜像，合格后自动重新收录（每镜像每小时一次）',
  };
}

function renderMirrors() {
  const list = filteredHosts();
  const el = $('#mirrorList');
  $('#listEmpty').hidden = list.length > 0;

  if (!list.length) {
    el.innerHTML = '';
    return;
  }

  const top = maxSpeed();

  el.innerHTML = list
    .map((h, i) => {
      const sp = fmtSpeed(h.speedBps);
      const pct = Math.max(2, Math.min(100, ((h.speedBps || 0) / top) * 100));
      const removed = h.status === 'removed';
      const rs = removed ? retestButtonState(h) : null;
      return `
      <article class="mirror" data-host="${esc(h.host)}" data-status="${h.status}" style="animation-delay:${Math.min(i * 30, 240)}ms">
        <div class="m-head">
          <span class="dot" data-s="${h.status}"></span>
          <h3>${esc(h.host)}</h3>
          <button class="pin-btn${isPinned(h.host) ? ' on' : ''}" data-act="pin" title="${isPinned(h.host) ? '取消置顶' : '置顶'}" aria-label="置顶">★</button>
          ${h.webOk ? '<span class="pill" data-s="web">网页</span>' : ''}
          ${h.kind === 'portal' ? '<span class="pill" data-s="portal">工具站</span>' : ''}
          <span class="pill" data-s="${h.status}">${LABEL[h.status] || h.status}</span>
        </div>
        <div class="m-metrics">
          <div class="metric"><b>${removed ? '—' : sp.v}</b><span>${removed ? '' : sp.u}</span></div>
          <div class="metric"><b>${h.latencyMs || '—'}</b><span>ms</span></div>
          <div class="metric"><b>${h.checks ? rate(h) : '—'}${h.checks ? '<i class="pct">%</i>' : ''}</b><span>成功率</span></div>
        </div>
        <div class="bar"><i data-s="${h.status}" style="width:${removed ? 100 : pct}%"></i></div>
        ${
          (() => {
            const lp = probeOf(h.host);
            if (!lp) return '';
            return `<div class="m-local"><span>本机实测</span><b>${speedText(lp.bps || 0)}</b><span>·</span><b>${lp.ttfb} ms</b></div>`;
          })()
        }
        <div class="m-foot">
          <span class="m-time">${removed ? esc(h.removedReason || '已剔除') : '检测于 ' + relTime(h.lastCheckedAt)}</span>
          <div class="m-actions">
            ${
              removed
                ? `<button class="act primary" data-act="retest"${rs.disabled ? ' disabled' : ''} title="${esc(rs.title)}">${rs.text}</button>
                   <button class="act" data-act="detail">详情</button>`
                : h.kind === 'portal'
                ? `<button class="act primary" data-act="open">打开站点</button>
                   <button class="act" data-act="detail">详情</button>`
                : `<button class="act" data-act="copy">复制</button>
                   <button class="act" data-act="test">测速</button>
                   <button class="act primary" data-act="detail">详情</button>`
            }
          </div>
        </div>
      </article>`;
    })
    .join('');

  $$('.mirror', el).forEach((card) => {
    const host = card.dataset.host;
    card.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-act]');
      const act = btn ? btn.dataset.act : 'detail';
      const h = S.data.hosts.find((x) => x.host === host);
      if (!h) return;
      if (act === 'pin') togglePin(host);
      else if (act === 'copy') copy(h.baseUrl, '已复制加速前缀');
      else if (act === 'test') runSpeedTest(host, btn);
      else if (act === 'retest') runRetest(host, btn);
      else if (act === 'open') window.open(h.baseUrl, '_blank', 'noopener');
      else openSheet(h);
    });
  });
}

/* ================= 按需测速 ================= */
async function runSpeedTest(host, btn) {
  const label = btn ? btn.dataset.label || btn.textContent : '';
  if (btn) {
    btn.dataset.label = label;
    btn.disabled = true;
    btn.textContent = '测速中';
  }
  try {
    const res = await fetch('/api/speed?host=' + encodeURIComponent(host), { cache: 'no-store' });
    const j = await res.json();
    if (j.ok) toast(`${host}：${speedText(j.speedBps)}（${fmtSize(j.sampleBytes)}）`);
    else toast(j.error || '测速失败');
  } catch {
    toast('测速请求失败');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = label;
    }
  }
}

/* ================= 已剔除镜像重新测试 ================= */
async function runRetest(host, btn) {
  if (retestBusy.has(host)) return;
  const h = S.data && S.data.hosts.find((x) => x.host === host);
  if (!h || h.status !== 'removed') {
    toast('该镜像当前不是已剔除状态');
    return;
  }

  retestBusy.add(host);
  renderMirrors();
  if (btn && btn.isConnected) {
    btn.disabled = true;
    btn.textContent = '测试中…';
  }
  if (sheetHost === host) {
    const shBtn = $('#shRetest');
    if (shBtn) {
      shBtn.disabled = true;
      shBtn.textContent = '测试中…';
    }
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 120000);
  let j = null;
  let httpOk = false;
  try {
    const res = await fetch('/api/host/retest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
      signal: ctl.signal,
    });
    httpOk = res.ok;
    j = await res.json().catch(() => null);
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    toast(aborted ? '重新测试超时，结果稍后可在列表中查看' : '重新测试请求失败，请稍后重试', 4000);
  } finally {
    clearTimeout(timer);
    retestBusy.delete(host);
  }

  if (j) {
    if (httpOk && j.ok) {
      toast(
        `${host}：${j.message || '重新测试通过，已重新收录'}${j.speedBps ? '（' + speedText(j.speedBps) + '）' : ''}`,
        4000
      );
    } else if (j.reason === 'failed') {
      toast(`${host}：${j.error || '重新测试未通过'}`, 4000);
    } else if (j.reason === 'cooldown') {
      toast(`${host}：重新测试冷却中，约 ${fmtRetestWait(j.waitMs || retestWaitMs(h))}后可再次触发`, 4000);
    } else if (j.reason === 'busy') {
      toast('该镜像正在重新测试中，请稍候', 3000);
    } else {
      toast(j.error || '重新测试失败', 4000);
    }
  }

  await loadState(true);

  // 抽屉打开且测的是同一镜像：用最新状态刷新抽屉内容
  if (sheetHost === host && !$('#sheet').hidden) {
    const updated = S.data && S.data.hosts.find((x) => x.host === host);
    if (updated) openSheet(updated);
    else closeSheet();
  }
}

/* ================= 为你测速（浏览器本机实测） ================= */
/**
 * 服务端测速代表机房视角，这里测的是「你这台设备到镜像」的真实链路。
 * 需要镜像返回 Access-Control-Allow-Origin，未放行的站点会被跳过。
 */
const PROBE_RAW = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore';
const PROBE_REL = 'https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-windows-amd64.exe';
let probing = false;

async function probeOne(h) {
  const base = String(h.baseUrl || 'https://' + h.host + '/').replace(/\/+$/, '');
  const ctl = new AbortController();
  const kill = setTimeout(() => ctl.abort(), 9000);
  const t0 = performance.now();
  try {
    const res = await fetch(base + '/' + PROBE_RAW + '?t=' + Date.now(), {
      mode: 'cors',
      cache: 'no-store',
      signal: ctl.signal,
    });
    const ttfb = Math.round(performance.now() - t0);
    if (!res.ok) return { ok: false, ttfb: 0 };
    await res.arrayBuffer();
    return { ok: true, ttfb };
  } catch {
    return { ok: false, ttfb: 0 };
  } finally {
    clearTimeout(kill);
  }
}

async function probeSpeed(h, budget = 192 * 1024, maxMs = 1600) {
  const base = String(h.baseUrl || 'https://' + h.host + '/').replace(/\/+$/, '');
  const ctl = new AbortController();
  const kill = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(base + '/' + PROBE_REL + '?t=' + Date.now(), {
      mode: 'cors',
      cache: 'no-store',
      signal: ctl.signal,
      headers: { Range: 'bytes=0-262143' },
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    let bytes = 0;
    const t0 = performance.now();
    while (bytes < budget) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (performance.now() - t0 > maxMs) break;
    }
    try {
      ctl.abort();
    } catch {
      /* 已结束 */
    }
    const ms = Math.max(performance.now() - t0, 1);
    return { bps: Math.round(bytes / (ms / 1000)), bytes };
  } catch {
    return null;
  } finally {
    clearTimeout(kill);
  }
}

async function runClientProbe() {
  if (probing) return;
  const btn = $('#probeBtn');
  const pool = activeHosts()
    .filter((h) => (h.kind === 'download' || h.kind === 'both') && ['fast', 'ok', 'slow'].includes(h.status))
    .slice(0, 24);

  if (!pool.length) {
    toast('当前没有可测的镜像');
    return;
  }

  probing = true;
  if (btn) btn.classList.add('busy');
  toast(`正在用你的网络实测 ${pool.length} 个镜像…`);

  const results = {};
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      while (cursor < pool.length) {
        const h = pool[cursor];
        cursor += 1;
        results[h.host] = await probeOne(h);
      }
    })
  );

  // 只给延迟最低的 8 个测吞吐，避免一次测速消耗过多流量
  const top = Object.entries(results)
    .filter(([, r]) => r.ok)
    .sort((a, b) => a[1].ttfb - b[1].ttfb)
    .slice(0, 8);
  await Promise.all(
    top.map(async ([host]) => {
      const h = pool.find((x) => x.host === host);
      if (!h) return;
      const s = await probeSpeed(h);
      if (s) results[host] = { ...results[host], bps: s.bps };
    })
  );

  probing = false;
  if (btn) btn.classList.remove('busy');

  const okCount = Object.values(results).filter((r) => r && r.ok).length;
  probe = { at: Date.now(), results };
  writeJson(PROBE_KEY, probe);

  if (okCount) {
    S.sort = 'local';
    renderMirrors();
    toast(`实测完成：${okCount} 个镜像可直连，已按你的网络排序`);
  } else {
    toast('实测完成：没有镜像允许浏览器直连（受同源策略限制）');
  }
}

$('#probeBtn').addEventListener('click', runClientProbe);

/* ================= 详情抽屉 ================= */
async function openSheet(h) {
  const mask = $('#sheetMask');
  const sheet = $('#sheet');
  mask.hidden = false;
  sheet.hidden = false;
  sheetHost = h.host;

  const sp = fmtSpeed(h.speedBps);
  const rs = h.status === 'removed' ? retestButtonState(h) : null;
  $('#sheetBody').innerHTML = `
    <div class="sh-title"><span class="dot" data-s="${h.status}"></span>${esc(h.host)}</div>
    <div class="sh-sub">${esc(h.name || '')} · ${h.webOk ? '支持网页加速' : '文件下载加速'}</div>
    <div class="sh-grid">
      <div class="sh-cell"><span>下载速度</span><b>${sp.u ? sp.v + ' ' + sp.u : '—'}</b></div>
      <div class="sh-cell"><span>响应延迟</span><b>${h.latencyMs || '—'} ms</b></div>
      <div class="sh-cell"><span>综合成功率</span><b>${h.checks ? rate(h) : '—'}%</b></div>
      <div class="sh-cell"><span>累计检测</span><b>${h.checks} 次</b></div>
    </div>
    <div class="sh-row"><span>当前状态</span><b>${LABEL[h.status] || h.status}</b></div>
    <div class="sh-row"><span>网页页面转发</span><b style="color:${h.webOk ? 'var(--ok)' : 'var(--muted)'}">${h.webOk ? '支持' : '不支持'}</b></div>
    <div class="sh-row"><span>最近检测</span><b>${relTime(h.lastCheckedAt)}</b></div>
    <div class="sh-row"><span>最近可用</span><b>${h.lastOkAt ? relTime(h.lastOkAt) : '未成功'}</b></div>
    <div class="sh-row"><span>收录来源</span><b>${h.source === 'discovered' ? '自动爬取收录' : '内置种子'}</b></div>
    ${h.removedReason ? `<div class="sh-row"><span>剔除原因</span><b style="color:var(--danger)">${esc(h.removedReason)}</b></div>` : ''}
    <div class="sh-row"><span>加速前缀</span><b style="font-family:var(--mono);font-size:11.5px">${esc(h.baseUrl)}</b></div>
    <div style="margin-top:14px">
      <div class="sh-sub" style="margin:0 0 6px">近 30 次检测</div>
      <div class="hist" id="sheetHist"><i style="height:30%"></i></div>
    </div>
    <div class="sh-actions">
      <button class="act" id="shCopy">${h.kind === 'portal' ? '复制站点地址' : '复制前缀'}</button>
      ${h.kind === 'portal' ? '<button class="act" id="shOpenSite">打开站点</button>' : ''}
      ${h.webOk ? '<button class="act" id="shOpen">打开网页</button>' : ''}
      ${
        h.status === 'removed'
          ? `<button class="btn-primary" id="shRetest"${rs.disabled ? ' disabled' : ''} title="${esc(rs.title)}">${
              rs.busy ? '测试中…' : rs.waitMs > 0 ? `重新测试（还需 ${fmtRetestWait(rs.waitMs)}）` : '重新测试'
            }</button>`
          : h.kind !== 'portal'
          ? '<button class="btn-primary" id="shTest">立即测速</button>'
          : ''
      }
    </div>`;

  $('#shCopy').addEventListener('click', () => copy(h.baseUrl, '已复制'));
  const siteBtn = $('#shOpenSite');
  if (siteBtn) siteBtn.addEventListener('click', () => window.open(h.baseUrl, '_blank', 'noopener'));
  const openBtn = $('#shOpen');
  if (openBtn)
    openBtn.addEventListener('click', () =>
      window.open(h.baseUrl + 'https://github.com/explore', '_blank', 'noopener')
    );
  const tBtn = $('#shTest');
  if (tBtn) tBtn.addEventListener('click', () => runSpeedTest(h.host, tBtn));
  const rBtn = $('#shRetest');
  if (rBtn) rBtn.addEventListener('click', () => runRetest(h.host, rBtn));

  // 历史柱状
  try {
    const r = await fetch(`/api/history?host=${encodeURIComponent(h.host)}&limit=30`, { cache: 'no-store' });
    const j = await r.json();
    const items = (j.items || []).slice().reverse();
    const hist = $('#sheetHist');
    if (hist && items.length) {
      const mx = Math.max(...items.map((x) => x.speedBps || 0), 1);
      hist.innerHTML = items
        .map((x) => {
          const hgt = x.ok ? Math.max(12, Math.round(((x.speedBps || 0) / mx) * 100)) : 100;
          const cls = !x.ok ? 'bad' : x.note === 'slow' ? 'slow' : '';
          return `<i class="${cls}" style="height:${hgt}%"></i>`;
        })
        .join('');
    } else if (hist) {
      hist.innerHTML = '<span style="font-size:11px;color:var(--muted)">暂无历史记录</span>';
    }
  } catch {
    /* ignore */
  }
}

function closeSheet() {
  $('#sheetMask').hidden = true;
  $('#sheet').hidden = true;
  sheetHost = null;
}
$('#sheetMask').addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
});

/* ================= 加速链接生成 ================= */
function normalizeGithubUrl(raw) {
  let v = String(raw || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  if (/^(github\.com|raw\.githubusercontent\.com|codeload\.github\.com)\//i.test(v)) return 'https://' + v;
  if (/^[\w.-]+\/[\w.-]+/.test(v)) return 'https://github.com/' + v;
  return 'https://' + v;
}

/** 区分「文件下载」与「网页访问」：Release 附件、raw、归档与常见二进制后缀视为文件 */
function isFileTarget(url) {
  const u = String(url || '');
  if (/\/releases\/download\//i.test(u)) return true;
  if (/\/archive\/refs\/(heads|tags)\//i.test(u)) return true;
  if (/raw\.githubusercontent\.com\//i.test(u)) return true;
  if (/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/raw\//i.test(u)) return true;
  return /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|exe|msi|dmg|pkg|deb|rpm|apk|jar|whl|iso|bin|pdf|png|jpe?g|gif|svg|webp|ico|mp4|webm|mp3|wav|woff2?|ttf|otf)(\?|#|$)/i.test(u);
}

function generate(urlOverride, opts = {}) {
  const raw = urlOverride != null ? urlOverride : $('#linkInput').value;
  const url = normalizeGithubUrl(raw);
  const box = $('#genResult');
  if (!url) {
    box.hidden = false;
    box.innerHTML = `<div class="gen-note">请先粘贴一个 GitHub 链接，例如 <code>https://github.com/jqlang/jq</code></div>`;
    return { ok: false, reason: '请先粘贴一个 GitHub 链接' };
  }

  const fileTarget = isFileTarget(url);

  const localMode = S.sort === 'local' && probeFresh();
  const hosts = activeHosts()
    .filter((h) => (h.kind === 'download' || h.kind === 'both') && ['fast', 'ok', 'slow'].includes(h.status))
    .sort((a, b) => {
      const pinDiff = (isPinned(b.host) ? 1 : 0) - (isPinned(a.host) ? 1 : 0);
      if (pinDiff) return pinDiff;
      if (localMode) {
        const pa = probeOf(a.host);
        const pb = probeOf(b.host);
        return (pb ? pb.bps || 0 : 0) - (pa ? pa.bps || 0 : 0);
      }
      return (b.speedBps || 0) - (a.speedBps || 0);
    })
    .slice(0, 8);

  box.hidden = false;
  if (!hosts.length) {
    box.innerHTML = `<div class="gen-note">当前没有可用镜像，请稍后再试（系统每 8 分钟自动复检）。</div>`;
    return { ok: false, reason: '当前没有可用镜像，请稍后再试' };
  }

  box.innerHTML =
    `<div class="gen-note">${localMode ? '已按你的网络实测排序' : '已按实测速度排序'}，点「复制」后粘贴到浏览器或下载工具即可。</div>` +
    hosts
      .map((h, i) => {
        const full = h.baseUrl.replace(/\/+$/, '') + '/' + url;
        const short = full.replace(/^https:\/\//, '');
        // 网页类目标优先走镜像网页加速；镜像不支持时回落到站内 /web 代理
        const actionUrl = fileTarget ? full : h.webOk ? h.baseUrl + url : proxyGuidePath(url);
        return `
        <div class="gen-row" style="animation-delay:${i * 30}ms">
          <span class="g-idx">${i + 1}</span>
          <div class="g-main">
            <div class="g-name">${esc(h.host)}${isPinned(h.host) ? '<span class="g-pin">置顶</span>' : ''}</div>
            <div class="g-url">${esc(short)}</div>
          </div>
          <span class="g-speed">${speedText(h.speedBps)}</span>
          <button class="mini-btn" data-copy-url="${esc(full)}">复制</button>
          <button class="mini-btn accent" data-open-url="${esc(withDeviceId(actionUrl))}">${fileTarget ? '下载' : '打开'}</button>
        </div>`;
      })
      .join('');

  $$('[data-copy-url]', box).forEach((b) => b.addEventListener('click', () => copy(b.dataset.copyUrl, '已复制加速链接')));
  $$('[data-open-url]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const u = b.dataset.openUrl;
      if (isStationAccelUrl(u)) openStationLink(u);
      else window.open(u, '_blank', 'noopener');
    })
  );

  if (relOn && !opts.fromAsset) loadReleases();

  return { ok: true, url, best: hosts[0].baseUrl.replace(/\/+$/, '') + '/' + url };
}

/* ================= Releases 列表 ================= */
let relOn = false;
let releaseLoadSeq = 0;
let releaseRenderTimer = null;
let releaseLastRepo = '';

$('#relSwitch').addEventListener('click', () => {
  relOn = !relOn;
  $('#relSwitch').setAttribute('aria-checked', relOn ? 'true' : 'false');
  if (relOn) loadReleases();
  else {
    releaseLoadSeq++;
    releaseLastRepo = '';
    clearTimeout(releaseRenderTimer);
    $('#relList').hidden = true;
  }
});

function repoFromInput() {
  const raw = normalizeGithubUrl($('#linkInput').value);
  const m =
    raw.match(/github\.com\/([^/]+)\/([^/?#]+)/i) ||
    raw.match(/raw\.githubusercontent\.com\/([^/]+)\/([^/?#]+)/i) ||
    raw.match(/^https?:\/\/([^/]+)\/([^/?#]+)/i);
  if (!m) return '';
  const owner = m[1];
  const name = m[2].replace(/\.git$/i, '');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) return '';
  return `${owner}/${name}`;
}

async function loadReleases() {
  clearTimeout(releaseRenderTimer);
  const seq = ++releaseLoadSeq;
  const box = $('#relList');
  const full = repoFromInput();
  box.hidden = false;

  if (!full) {
    releaseLastRepo = '';
    box.innerHTML = '<div class="rel-empty">请先在输入框填写仓库地址，例如 <code>jqlang/jq</code></div>';
    return;
  }
  releaseLastRepo = full;

  box.innerHTML = '<div class="loading"><span class="spinner"></span>正在获取 Releases…</div>';

  try {
    const r = await fetch('/api/releases?repo=' + encodeURIComponent(full), { cache: 'no-store' });
    const j = await r.json();
    if (seq !== releaseLoadSeq) return;
    if (!j.ok) throw new Error(j.error || '获取失败');
    if (!Array.isArray(j.items) || !j.items.length) {
      box.innerHTML = `<div class="rel-empty">${esc(full)} 暂无公开的 Release</div>`;
      return;
    }

    box.innerHTML = j.items
      .map((rel) => {
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        return `
      <div class="rel-item">
        <div class="rel-head">
          <b>${esc(rel.tag)}</b>
          <span>${rel.publishedAt ? relTime(rel.publishedAt) : ''}${rel.prerelease ? ' · 预发布' : ''}</span>
        </div>
        <div class="rel-assets">
          ${
            assets.length
              ? assets
                  .map(
                    (a) => `
              <div class="rel-asset" role="button" tabindex="0" data-url="${esc(a.url || '')}" data-name="${esc(a.name || '')}">
                <span class="an">${esc(a.name || '未命名附件')}</span>
                <span class="as">${fmtSize(a.size)}</span>
                <button class="rel-dl" type="button" tabindex="-1" aria-label="下载 ${esc(a.name || '附件')}">下载</button>
              </div>`
                  )
                  .join('')
              : '<div class="rel-empty" style="padding:9px 11px">该版本没有附件</div>'
          }
        </div>
      </div>`;
      })
      .join('');
  } catch (e) {
    if (seq !== releaseLoadSeq) return;
    box.innerHTML = `<div class="rel-empty">${esc(e.message)}</div>`;
  }
}

/* 整行与行尾「下载」按钮共用同一处理逻辑：
   生成该附件的加速地址后直接打开下载，并在下方保留完整镜像列表 */
function downloadReleaseAsset(row) {
  if (!row || row.classList.contains('is-downloading')) return;

  const url = row.dataset.url || '';
  const name = row.dataset.name || '附件';
  if (!url) {
    toast('该附件缺少下载地址');
    return;
  }

  $('#linkInput').value = url;
  const res = generate(url, { fromAsset: true });
  if (!res || !res.ok) {
    toast(res?.reason || '加速地址生成失败，请稍后重试');
    return;
  }

  row.classList.add('is-downloading');
  setTimeout(() => row.classList.remove('is-downloading'), 1200);

  if (isStationAccelUrl(res.best)) {
    openStationLink(res.best);
    return;
  }

  const win = window.open(res.best, '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      /* 跨域时忽略 */
    }
    toast(`正在下载 ${name}`);
  } else {
    toast('新窗口被浏览器拦截，加速地址已生成，请在下方结果中手动打开');
    $('#genResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

const relListBox = $('#relList');
relListBox.addEventListener('click', (e) => {
  const row = e.target.closest('.rel-asset');
  if (!row) return;
  e.preventDefault();
  downloadReleaseAsset(row);
});
relListBox.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest('.rel-asset');
  if (!row) return;
  e.preventDefault();
  downloadReleaseAsset(row);
});

$('#genBtn').addEventListener('click', () => generate());
$('#linkInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') generate();
});
$('#linkInput').addEventListener('input', () => {
  if (!relOn) return;
  clearTimeout(releaseRenderTimer);
  releaseRenderTimer = setTimeout(() => {
    const full = repoFromInput();
    if (!full || full === releaseLastRepo) return;
    loadReleases();
  }, 350);
});
$$('[data-sample]').forEach((b) =>
  b.addEventListener('click', () => {
    $('#linkInput').value = b.dataset.sample;
    generate();
  })
);

/* ================= 镜像页 ================= */
let searchRenderTimer = null;
$('#searchInput').addEventListener('input', (e) => {
  S.query = e.target.value.trim().toLowerCase();
  clearTimeout(searchRenderTimer);
  searchRenderTimer = setTimeout(() => {
    renderMirrors();
  }, 120);
});

$$('#filters .filter').forEach((f) =>
  f.addEventListener('click', () => {
    S.filter = f.dataset.filter;
    $$('#filters .filter').forEach((x) => x.classList.toggle('active', x === f));
    clearTimeout(searchRenderTimer);
    renderMirrors();
  })
);

function sortModes() {
  return probeFresh() ? ['local', 'speed', 'latency', 'recent'] : ['speed', 'latency', 'recent'];
}
const SORT_LABEL = { local: '按你的网络实测排序', speed: '按服务端测速排序', latency: '按延迟排序', recent: '按更新时间排序' };
$('#sortBtn').addEventListener('click', () => {
  const modes = sortModes();
  const i = modes.indexOf(S.sort);
  S.sort = modes[(i + 1) % modes.length];
  toast(SORT_LABEL[S.sort]);
  clearTimeout(searchRenderTimer);
  renderMirrors();
});

/* ================= 刷新 ================= */
$('#refreshBtn').addEventListener('click', async () => {
  if (S.busy) return;
  S.busy = true;
  $('#refreshBtn').classList.add('spinning');
  try {
    const res = await fetch('/api/refresh', { method: 'POST' });
    const j = await res.json();
    if (j.started) {
      toast('已开始滚动复检本批节点');
      setTimeout(() => loadState(true), 1500);
    } else if (j.reason === 'cooldown') {
      toast(`刚检测过，${Math.ceil((j.waitMs || 0) / 1000)} 秒后可再次手动检测`);
    } else {
      toast('检测正在进行中…');
    }
  } catch {
    toast('刷新失败');
  } finally {
    S.busy = false;
    setTimeout(() => {
      if (!(S.data && S.data.progress && S.data.progress.running)) $('#refreshBtn').classList.remove('spinning');
    }, 1200);
  }
});

/* ================= 仓库浏览 ================= */
function parseRepo(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const p = s.split('/').filter(Boolean);
  return p.length >= 2 ? `${p[0]}/${p[1]}` : '';
}

let webMode = 'web';
let currentRepo = '';
let repoLoadSeq = 0;

$$('#modeSeg .seg-btn').forEach((b) =>
  b.addEventListener('click', () => {
    webMode = b.dataset.mode;
    $$('#modeSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    if (!currentRepo) return;
    if (webMode === 'web') loadWeb(currentRepo);
    else loadFiles(currentRepo);
  })
);

async function openRepo(raw) {
  const full = parseRepo(raw);
  if (!full) {
    repoLoadSeq++;
    $('#repoState').hidden = false;
    $('#repoState').innerHTML = `<div class="err-box">请输入 <code>作者/仓库名</code>，例如 <code>jqlang/jq</code></div>`;
    return;
  }
  $('#repoInput').value = full;
  currentRepo = full;
  if (webMode === 'web') loadWeb(full);
  else loadFiles(full);
}

/** 内嵌网页模式 */
function loadWeb(full) {
  const seq = ++repoLoadSeq;
  const target = 'https://github.com/' + full;
  const src = withDeviceId(proxyGuidePath(target));

  $('#webWrap').hidden = false;
  $('#repoState').hidden = true;
  $('#webOpen').href = src;
  $('#webOpen').onclick = (e) => {
    e.preventDefault();
    openStationLink(src);
  };
  // 网页加速占满视口，隐藏站点页脚，避免页脚紧贴 iframe 底部显得突兀
  document.documentElement.classList.add('web-mode');

  const via = $('#webVia');
  via.innerHTML = '<i class="live-dot"></i>正在抓取页面…';
  $('#webFrame').src = src;

  // 先探一次，失败则自动降级到文件列表，避免用户对着空白 iframe
  deviceFetch(src + '&check=1', { cache: 'no-store' })
    .then(async (r) => {
      if (seq !== repoLoadSeq) return null;
      if (r.status === 429) {
        // 限流提示已由 deviceFetch 弹出；暂停加载，不降级到文件模式
        $('#webFrame').src = 'about:blank';
        via.innerHTML = '<i class="live-dot"></i>访问过于频繁，已暂停加载';
        return null;
      }
      return r.json();
    })
    .then((j) => {
      if (seq !== repoLoadSeq) return;
      if (!j) return;
      if (j && j.ok) {
        via.innerHTML = `<i class="live-dot"></i>已转发 · ${j.via === 'direct' ? '直连 GitHub' : 'via ' + esc(j.via)}`;
      } else {
        throw new Error((j && j.error) || '网页加速不可用');
      }
    })
    .catch((e) => {
      if (seq !== repoLoadSeq) return;
      toast('网页加速不可用，已切换文件模式');
      webMode = 'files';
      $$('#modeSeg .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.mode === 'files'));
      $('#webWrap').hidden = true;
      $('#repoState').hidden = false;
      loadFiles(full, e.message);
    });
}

/** 文件列表模式 */
async function loadFiles(full, notice) {
  const seq = ++repoLoadSeq;
  const box = $('#repoState');
  $('#webWrap').hidden = true;
  document.documentElement.classList.remove('web-mode');
  box.hidden = false;
  box.innerHTML = `<div class="loading"><span class="spinner"></span>正在通过镜像读取仓库…</div>`;

  try {
    const r = await fetch('/api/repo?repo=' + encodeURIComponent(full), { cache: 'no-store' });
    const j = await r.json();
    if (seq !== repoLoadSeq) return;
    if (!j.ok) throw new Error(j.error || '读取失败');
    renderRepo(j.meta, j.tree);
  } catch (e) {
    if (seq !== repoLoadSeq) return;
    box.innerHTML = `<div class="err-box">${esc(e.message)}<br><span style="opacity:.75;font-size:12px">可稍后重试，或换一个仓库试试。</span></div>`;
  }
}

function renderRepo(meta, tree) {
  const box = $('#repoState');
  const files = tree.files || [];
  const rootFiles = files.filter((f) => !f.path.includes('/')).slice(0, 60);
  const shown = rootFiles.length ? rootFiles : files.slice(0, 60);

  box.innerHTML = `
    <div class="repo-head">
      <div class="repo-title"><code>${esc(meta.full)}</code></div>
      ${meta.description ? `<div class="repo-desc">${esc(meta.description)}</div>` : ''}
      <div class="repo-tags">
        <span class="tag">★ ${meta.stars}</span>
        <span class="tag">分支 ${esc(meta.branch)}</span>
        ${meta.language ? `<span class="tag">${esc(meta.language)}</span>` : ''}
        ${meta.license ? `<span class="tag">${esc(meta.license)}</span>` : ''}
        <span class="tag">${files.length} 个文件</span>
      </div>
    </div>
    <div class="file-panel">
      <div class="file-panel-head">
        <span>仓库文件${rootFiles.length ? '（根目录）' : ''}</span>
        <span>共 ${tree.total || files.length}</span>
      </div>
      <div class="file-list" id="fileList">
        ${shown
          .map(
            (f) => `
          <div class="file-row" role="button" tabindex="0" data-path="${esc(f.path)}">
            <svg viewBox="0 0 24 24" width="15" height="15"><path d="M7 3h7l4 4v14H7z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M14 3v4h4" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>
            <span class="fname">${esc(f.path)}</span>
            <span class="fsize">${fmtSize(f.size)}</span>
            <button class="file-dl" type="button" data-path="${esc(f.path)}" aria-label="下载 ${esc(f.path)}">下载</button>
          </div>`
          )
          .join('') || '<div class="empty">未找到文件</div>'}
      </div>
    </div>
    <div id="codeSlot"></div>`;

  $$('#fileList .file-row').forEach((row) => {
    const open = () => loadFile(meta, row.dataset.path);
    row.addEventListener('click', (e) => {
      if (e.target.closest('.file-dl')) return;
      open();
    });
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('.file-dl')) return;
      e.preventDefault();
      open();
    });
  });
  $$('#fileList .file-dl').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      downloadRepoFile(meta, btn.dataset.path, btn);
    })
  );
}

/** 下载单个仓库文件：服务端流式转发，前端以 Blob 落盘，失败可提示原因 */
async function downloadRepoFile(meta, path, btn) {
  if (!meta || !path) {
    toast('文件路径无效');
    return;
  }
  const name = path.split('/').pop() || '文件';
  const label = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '下载中';
  }
  try {
    const u =
      '/api/repo/download?repo=' +
      encodeURIComponent(meta.full) +
      '&branch=' +
      encodeURIComponent(meta.branch || 'main') +
      '&path=' +
      encodeURIComponent(path);
    const r = await deviceFetch(u, { cache: 'no-store' });
    if (!r.ok) {
      let msg = '下载失败，请稍后重试';
      try {
        const j = await r.json();
        msg = j.error || msg;
      } catch {
        /* 非 JSON 错误响应 */
      }
      if (r.status === 429) {
        const err = new Error(msg);
        err.limitShown = true;
        throw err;
      }
      throw new Error(msg);
    }
    const blob = await r.blob();
    if (!blob.size) throw new Error('文件内容为空');
    const obj = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = obj;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(obj), 5000);
    toast(`已下载 ${name}`);
  } catch (e) {
    if (!(e && e.limitShown)) toast(e.message || '下载失败，请稍后重试');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = label || '下载';
    }
  }
}

async function loadFile(meta, path) {
  const slot = $('#codeSlot');
  slot.innerHTML = `<div class="loading"><span class="spinner"></span>读取 ${esc(path)}…</div>`;
  try {
    const r = await fetch(
      `/api/repo/file?repo=${encodeURIComponent(meta.full)}&branch=${encodeURIComponent(meta.branch)}&path=${encodeURIComponent(path)}`,
      { cache: 'no-store' }
    );
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || '读取失败');
    const text = j.data.text || '';
    const lines = text.split('\n').slice(0, 1200);
    slot.innerHTML = `
      <div class="code-view">
        <div class="code-head">
          <span class="p">${esc(path)}</span>
          <button class="act" id="copyCode" style="height:28px;padding:0 10px;font-size:11.5px">复制</button>
        </div>
        <pre class="code">${lines
          .map((l, i) => `<span class="ln">${i + 1}</span>${esc(l)}`)
          .join('\n')}</pre>
      </div>`;
    $('#copyCode').addEventListener('click', () => copy(text, '已复制文件内容'));
    slot.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    slot.innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
  }
}

$('#repoBtn').addEventListener('click', () => openRepo($('#repoInput').value));
$('#repoInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') openRepo(e.target.value);
});
$$('[data-repo]').forEach((b) => b.addEventListener('click', () => openRepo(b.dataset.repo)));

/* ================= 镜像上报 ================= */
const KIND_TEXT = { auto: '自动检测', download: '文件加速型', web: '路由转发型', both: '两类兼具' };

const LIST_LABEL = { download: '文件加速型', web: '路由转发型', both: '文件加速型 + 路由转发型' };

async function loadQuota() {
  const el = $('#quotaLine');
  if (!el) return;
  try {
    const r = await fetch('/api/report-quota', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.ok) {
      el.textContent =
        j.remaining > 0
          ? `本小时还可实测 ${j.remaining} 次（上限 ${j.limit}）。重复提交不消耗额度。`
          : `本小时额度已用完（上限 ${j.limit}），约 ${Math.ceil((j.resetAt - Date.now()) / 60000)} 分钟后恢复。`;
    }
  } catch {
    el.textContent = '';
  }
}

async function loadReports() {
  const box = $('#reportList');
  if (!box) return;
  try {
    const r = await fetch('/api/reports', { cache: 'no-store' });
    const j = await r.json();
    const items = (j && j.items) || [];
    const st = (j && j.stats) || null;
    const statsEl = $('#reportStats');
    if (statsEl) statsEl.textContent = st ? `通过 ${st.approved} · 未通过 ${st.rejected}` : '';
    renderReportSummary(st);

    if (!items.length) {
      box.innerHTML = '<div class="empty">还没有上报记录，欢迎提交第一个镜像</div>';
      return;
    }
    box.innerHTML = items
      .map(
        (it) => `
      <div class="report-row">
        <span class="rr-host">${esc(it.host)}</span>
        <span class="rr-kind">${KIND_TEXT[it.kind] || '文件加速'}</span>
        <span class="rr-badge ${it.status === 'approved' ? 'ok' : 'no'}">${
          it.status === 'approved' ? '已收录' : '未通过'
        }</span>
        <span class="rr-time">${relTime(it.at)}</span>
      </div>`
      )
      .join('');
  } catch {
    box.innerHTML = '<div class="empty">上报记录加载失败</div>';
  }
}

/** 上报汇总：KPI 滚动 + 类型分布 + 7 天趋势 */
function renderReportSummary(st) {
  if (!st) return;

  countUp($('#rpTotal'), st.total || 0);
  countUp($('#rpPassRate'), st.passRate || 0, { suffix: '%', decimals: 1 });
  countUp($('#rpApproved'), st.approved || 0);
  countUp($('#rpRejected'), st.rejected || 0);
  countUp($('#rpHosts'), st.uniqueHosts || 0);

  const k = st.byKind || { download: 0, web: 0, both: 0 };
  const sum = Math.max(1, (k.download || 0) + (k.web || 0) + (k.both || 0));
  const pct = (n) => Math.round(((n || 0) / sum) * 100);

  if ($('#rpKindDl')) $('#rpKindDl').style.width = pct(k.download) + '%';
  if ($('#rpKindWeb')) $('#rpKindWeb').style.width = pct(k.web) + '%';
  if ($('#rpKindBoth')) $('#rpKindBoth').style.width = pct(k.both) + '%';
  if ($('#rpKindDlNum')) $('#rpKindDlNum').textContent = k.download || 0;
  if ($('#rpKindWebNum')) $('#rpKindWebNum').textContent = k.web || 0;
  if ($('#rpKindBothNum')) $('#rpKindBothNum').textContent = k.both || 0;

  const chart = $('#rpTrendChart');
  if (!chart) return;
  const daily = st.daily || {};
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const row = daily[key] || { total: 0, approved: 0 };
    days.push({ key, label: `${d.getMonth() + 1}/${d.getDate()}`, ...row });
  }

  const max = Math.max(1, ...days.map((d) => d.total || 0));
  chart.innerHTML = days
    .map((d) => {
      const h = Math.round(((d.total || 0) / max) * 100);
      const g = d.total ? Math.round((d.approved / d.total) * h) : 0;
      const b = Math.max(0, h - g);
      return `
      <div class="nc-trend-col" title="${d.key}：${d.total} 次">
        <div class="nc-trend-bars">
          <i class="good" style="height:${g}%"></i>
          <i class="bad" style="height:${b}%"></i>
        </div>
        <span class="nc-trend-x">${d.label}</span>
      </div>`;
    })
    .join('');
}

async function submitReport() {
  const input = $('#reportInput');
  const btn = $('#reportBtn');
  const box = $('#reportResult');
  const url = input.value.trim();

  if (!url) {
    box.hidden = false;
    box.className = 'report-result warn';
    box.textContent = '请先填写镜像地址，例如 https://ghproxy.example.com/';
    return;
  }

  btn.disabled = true;
  btn.textContent = '测试中…';
  box.hidden = false;
  box.className = 'report-result';
  box.textContent = '正在实测该镜像，请稍候（约 10–25 秒）…';

  try {
    const r = await fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const j = await r.json();
    box.className = 'report-result ' + (j.status === 'approved' ? 'ok' : j.ok ? 'warn' : 'bad');
    box.innerHTML =
      `<div>${esc(j.message || j.reason || '提交完成')}</div>` +
      (Array.isArray(j.steps) && j.steps.length
        ? `<ul class="rep-steps">${j.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>`
        : '');
    if (j.ok) input.value = '';
    if (j.status === 'approved') {
      toast('镜像已通过审核并收录');
      loadState(true);
      loadReports();
    }
  } catch (e) {
    box.className = 'report-result bad';
    box.textContent = '提交失败：' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '提交';
    loadQuota();
  }
}

$('#reportBtn').addEventListener('click', submitReport);
$('#reportInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submitReport();
});

/* ================= 榜单（本周增长 / 高星总榜） ================= */
let rankTab = 'week';
const rankPage = { week: 1, all: 1, zh: 1 };
const rankLoaded = { week: false, all: false, zh: false };
let rankRequestController = null;
let rankInFlight = null;
const PAGE_SIZE = 10;

const LANG_COLOR = {
  JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572A5', Go: '#00ADD8',
  Rust: '#dea584', Java: '#b07219', 'C++': '#f34b7d', C: '#555555', 'C#': '#178600',
  Shell: '#89e051', Ruby: '#701516', HTML: '#e34c26', CSS: '#563d7c', Vue: '#41b883',
  Swift: '#F05138', Kotlin: '#A97BFF', Dart: '#00B4AB', PHP: '#4F5D95', Lua: '#000080',
  Zig: '#ec915c', 'Jupyter Notebook': '#DA5B0B', MDX: '#fcb32c', Svelte: '#ff3e00',
};

const langColor = (l) => LANG_COLOR[l] || 'var(--muted)';
const rankKey = (t) => 'gha-rank-' + t;

function compactNum(n) {
  if (n >= 10000) return (n / 1000).toFixed(0) + 'k';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

/** 两次快照是否等价：同一更新时间且条目数、首尾一致，即视为同一份数据 */
function sameRankSnapshot(a, b) {
  if (!a || !b) return false;
  const ai = Array.isArray(a.items) ? a.items : [];
  const bi = Array.isArray(b.items) ? b.items : [];
  if (a.at !== b.at || ai.length !== bi.length) return false;
  if (ai.length === 0) return true;
  return ai[0].fullName === bi[0].fullName && ai[ai.length - 1].fullName === bi[bi.length - 1].fullName;
}

/** 拉取某一页：只读服务端缓存，不会触发 GitHub 抓取（榜单每天 07:00 自动刷新） */
async function loadRank(tab, page) {
  const listEl = $('#rankList');
  if (!listEl) return;

  const p = Math.max(1, page || rankPage[tab] || 1);
  rankPage[tab] = p;

  const skeleton = () => Array.from({ length: 5 }, () => '<div class="skel" style="height:96px"></div>').join('');

  let painted = false;
  let cachedData = null;
  if (p === 1) {
    try {
      const ls = localStorage.getItem(rankKey(tab));
      if (ls) {
        cachedData = JSON.parse(ls);
        // 缓存先出内容但不播入场动画：网络返回后若数据有变还要再绘一次，
        // 两次动画会让人误以为页面被刷新了两遍。
        renderRank(cachedData, { cached: true }, tab, false);
        painted = true;
      }
    } catch {
      /* 缓存损坏则忽略 */
    }
  }
  if (!painted) {
    listEl.innerHTML = skeleton();
    $('#rankPager').hidden = true;
  }

  let controller = null;
  try {
    const qs = `type=${tab}&page=${p}&pageSize=${PAGE_SIZE}`;
    if (rankRequestController) rankRequestController.abort();
    controller = new AbortController();
    rankRequestController = controller;
    rankInFlight = { tab, page: p };
    const r = await fetch('/api/trending?' + qs, { cache: 'no-store', signal: controller.signal });
    const j = await r.json();
    if (tab !== rankTab || p !== rankPage[tab]) return;

    if (!j || !j.ok) {
      if (!painted) {
        listEl.innerHTML = `<div class="err-box"><b>榜单获取失败</b><br>${esc((j && j.error) || '未知错误')}<br>
          <span style="font-size:12px;opacity:.85">热榜每天 07:00（北京时间）自动更新，请稍后再来查看。</span></div>`;
      }
      return;
    }
    rankLoaded[tab] = true;

    if (p === 1) {
      try {
        localStorage.setItem(rankKey(tab), JSON.stringify(j.data));
      } catch {
        /* 存储满时忽略 */
      }
    }
    // 与缓存等价就不再重绘，避免同一份内容被整体替换两次。
    if (painted && sameRankSnapshot(cachedData, j.data)) return;
    renderRank(j.data, j, tab);
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (tab !== rankTab || p !== rankPage[tab]) return;
    if (!painted) listEl.innerHTML = `<div class="err-box"><b>网络异常</b><br>${esc(e.message)}</div>`;
  } finally {
    if (controller && rankRequestController === controller) rankInFlight = null;
  }
}

function renderRank(d, meta, tab, animate = true) {
  if (!d) return;

  const weekEl = $('#rankWeek');
  const titleEl = $('#rankTitle');
  if (tab === 'all') {
    if (titleEl) titleEl.textContent = '高星总榜';
    weekEl.innerHTML = `按仓库总 star 排序 · 更新于 ${relTime(d.at)}`;
  } else if (tab === 'zh') {
    if (titleEl) titleEl.textContent = '中文热榜';
    weekEl.innerHTML = `${esc(d.weekLabel || '')} · 中文项目 star 增长 · 更新于 ${relTime(d.at)}`;
  } else {
    if (titleEl) titleEl.textContent = '本周热榜';
    weekEl.innerHTML = `${esc(d.weekLabel)} · 第 ${d.weekNo} 周 · 更新于 ${relTime(d.at)}`;
  }

  const note = $('#rankNote');
  const msgs = [];
  if (meta && meta.stale) msgs.push('当前是上一次的成功结果，最新数据获取失败：' + (meta.warning || ''));
  if (d.warnings && d.warnings.length) msgs.push(...d.warnings);
  if (d.notice) msgs.push(d.notice);
  if (msgs.length) {
    note.hidden = false;
    note.innerHTML = msgs.map((m) => '· ' + esc(m)).join('<br>');
  } else {
    note.hidden = true;
  }

  const list = $('#rankList');
  const items = d.items || [];
  const paging = d.paging || null;

  if (!items.length) {
    list.innerHTML = `<div class="empty" style="line-height:1.7">${esc(d.notice || '暂无数据')}</div>`;
    $('#rankPager').hidden = true;
    return;
  }

  list.innerHTML = items
    .map((it, i) => {
      const proxied = proxyGuidePath(it.url);
      const hasDelta = tab !== 'all' && it.weekDelta != null && it.weekDelta > 0;
      const right = hasDelta
        ? `<span class="r-delta">+${Number(it.weekDelta).toLocaleString('en-US')}</span>`
        : `<span class="r-stars">★ ${compactNum(it.stars)}</span>`;
      const anim = animate ? ` style="animation-delay:${Math.min(i * 20, 160)}ms"` : '';
      return `
      <article class="rank-item${animate ? '' : ' no-anim'}"${anim}>
        <div class="r-top">
          <span class="r-no">${it.rank}</span>
          <div class="r-main">
            <a class="r-name" href="${esc(proxied)}" target="_blank" rel="noopener">${esc(it.fullName)}</a>
            <p class="r-desc" title="${esc(it.description || '')}">${esc(
              it.introZh || it.description || '暂无简介'
            )}</p>
          </div>
          ${right}
        </div>
        <div class="r-meta">
          ${it.language ? `<span class="lang"><i style="background:${langColor(it.language)}"></i>${esc(it.language)}</span>` : ''}
          ${tab !== 'all' ? `<span>★ ${compactNum(it.stars)}</span>` : ''}
          <span>${esc(it.owner || '')}</span>
          <a class="r-open" href="${esc(proxied)}" target="_blank" rel="noopener">打开</a>
        </div>
      </article>`;
    })
    .join('');

  // 分页条
  const pager = $('#rankPager');
  if (paging && paging.totalPages > 1) {
    pager.hidden = false;
    const from = (paging.page - 1) * paging.pageSize + 1;
    const to = from + items.length - 1;
    $('#rankPageInfo').textContent = `${from}–${to} / 共 ${paging.total}`;
    $('#rankPrev').disabled = !paging.hasPrev;
    $('#rankNext').disabled = !paging.hasMore;
  } else {
    pager.hidden = true;
  }
}

// 热榜条目的仓库名与「打开」按钮都是站内 /proxy 新标签跳转；统一走 openStationLink
// 复用加载过渡态、限流预检、opener 隔离与失败兜底，避免 /proxy 抓取期间新标签白屏。
// 鼠标左键与键盘 Enter 均会派发 click；修饰键/中键与外链保留浏览器原生行为。
$('#rankList').addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target && e.target.closest && e.target.closest('a.r-name, a.r-open');
  if (!a) return;
  const href = a.getAttribute('href');
  if (!href || !isStationAccelUrl(href)) return;
  e.preventDefault();
  openStationLink(href);
});

$$('#rankSeg .seg-btn').forEach((b) =>
  b.addEventListener('click', () => {
    rankTab = b.dataset.rank;
    $$('#rankSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    loadRank(rankTab, 1);
  })
);

$('#rankPrev').addEventListener('click', () => {
  if (rankPage[rankTab] > 1) {
    loadRank(rankTab, rankPage[rankTab] - 1);
    $('#rankList').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

$('#rankNext').addEventListener('click', () => {
  loadRank(rankTab, rankPage[rankTab] + 1);
  $('#rankList').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ================= 服务状态 ================= */
let statusView = 'hour'; // 'hour' 按小时 | 'day' 按天

async function loadStatus() {
  try {
    const qs = statusView === 'day' ? '' : '?h=24';
    const r = await fetch('/api/status' + qs, { cache: 'no-store' });
    const j = await r.json();
    if (!j || !j.ok) throw new Error('状态获取失败');
    renderStatus(j);
  } catch (e) {
    $('#statusTitle').textContent = '状态获取失败';
    $('#statusSub').textContent = e.message;
  }
}

$$('#statusSeg .seg-btn').forEach((b) =>
  b.addEventListener('click', () => {
    statusView = b.dataset.view;
    $$('#statusSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    loadStatus();
  })
);

function renderStatus(s) {
  const hero = $('#statusHero');
  hero.className = 'status-hero' + (s.overall === 'down' ? ' bad' : s.overall === 'degraded' ? ' warn' : '');
  $('#statusIcon').textContent = s.overall === 'operational' ? '✓' : s.overall === 'degraded' ? '!' : '✕';
  $('#statusTitle').textContent =
    s.overall === 'operational' ? '所有服务运行正常' : s.overall === 'degraded' ? '部分服务降级' : '服务异常';
  $('#statusSub').textContent = `第 ${s.round} 轮检测 · 更新于 ${relTime(s.updatedAt)}`;
  $('#statusUptime').textContent = s.uptimePct != null ? s.uptimePct.toFixed(1) + '%' : '—';

  /* ---- 组件 × 时间粒度（小时 / 天） ---- */
  const dayView = statusView === 'day';
  const m = s.monthly || { month: '', days: 0, months: [], components: [] };
  const h = s.hourly || { hours: 24, components: [] };

  const ICON = { operational: '✓', degraded: '!', down: '✕' };
  const clsOf = (ratio) => (ratio >= 0.9 ? 'ok' : ratio >= 0.5 ? 'warn' : 'bad');

  const rows = dayView ? m.components || [] : h.components || [];

  $('#statusComps').innerHTML = rows
    .map((c) => {
      const cells = dayView
        ? (c.days || [])
            .map((d) => {
              if (d.ratio == null) {
                return `<i class="na" title="${esc(d.d)} ${d.future ? '· 尚未到达' : '· 当日无采集数据'}"></i>`;
              }
              return `<i class="${clsOf(d.ratio)}" title="${esc(d.d)} · ${Math.round(d.ratio * 100)}%${
                d.samples ? ' · ' + d.samples + ' 次检测' : ''
              }"></i>`;
            })
            .join('')
        : (c.cells || [])
            .map((d) => {
              if (d.ratio == null) {
                // 空白格 = 该小时没有进程在跑（沙箱休眠），不是检测失败。
                // 明说原因，否则用户会以为是服务挂了。
                return `<i class="na" title="${esc(d.k)} 时 · 服务休眠未运行，该时段未采集"></i>`;
              }
              return `<i class="${clsOf(d.ratio)}" title="${esc(d.k)} 时 · ${Math.round(d.ratio * 100)}%${
                d.samples ? ' · ' + d.samples + ' 次检测' : ''
              }"></i>`;
            })
            .join('');

      const pctText = c.uptimePct == null ? '—' : c.uptimePct.toFixed(2) + '%';
      return `<div class="comp-row">
        <div class="comp-line">
          <span class="comp-icon" data-s="${c.status}">${ICON[c.status] || '·'}</span>
          <span class="comp-name">${esc(c.name)}</span>
          <span class="comp-pct" title="${esc(c.detail || '')}">${pctText}</span>
        </div>
        <div class="comp-bars">${cells}</div>
      </div>`;
    })
    .join('');

  const hint = $('#sysHint');
  if (hint) {
    if (dayView) {
      const first = (m.components || [])[0];
      const covered = first ? first.days.filter((d) => d.ratio != null).length : 0;
      hint.textContent = m.days ? `${m.days} 天 · 已采集 ${covered} 天` : '按天查看可用性';
    } else {
      const first = (h.components || [])[0];
      const covered = first ? first.cells.filter((d) => d.ratio != null).length : 0;
      const span = h.hours || 24;
      // 有缺口时把原因写清楚：空白格来自服务休眠（无访问期间进程被回收），
      // 不是检测失败。补一句「访问即补采」让用户知道打开页面就会补上当前时段。
      if (!covered) {
        hint.textContent = `最近 ${span} 小时 · 归档累积中，完成一轮检测后自动填充`;
      } else if (covered < span) {
        hint.textContent = `最近 ${span} 小时 · 已采集 ${covered} 个时段（其余时段服务休眠未运行）`;
      } else {
        hint.textContent = `最近 ${span} 小时 · 已采集 ${covered} 个时段`;
      }
    }
  }

  const evs = s.events || [];
  $('#statusEvents').innerHTML = evs.length
    ? evs
        .map(
          (e) => `
      <div class="se-row">
        <span class="se-time">${relTime(e.at)}</span>
        <span class="se-msg">${e.host ? `<span class="se-host">${esc(e.host)}</span> ` : ''}${esc(e.msg)}</span>
      </div>`
        )
        .join('')
    : '<div class="empty" style="padding:20px">暂无事件</div>';
}

/* ================= AI 爬取记录 ================= */
function renderCrawl(d) {
  const card = $('#crawlCard');
  if (!card) return;
  const log = (d.crawlLog && d.crawlLog[0]) || null;
  const sources = (log && log.sources) || (d.crawl && d.crawl.sources) || [];
  const lastAt = (log && log.at) || (d.crawl && d.crawl.lastAt);

  if (!lastAt && !sources.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const added = log ? log.added : d.crawl.lastAdded || 0;
  const cand = log ? log.candidates : 0;
  $('#crawlMeta').textContent = lastAt
    ? `上次爬取 ${relTime(lastAt)} · 候选 ${cand} 个 · 新收录 ${added} 个`
    : '等待首次爬取…';

  const badge = $('#crawlBadge');
  badge.textContent = added > 0 ? `+${added} 新镜像` : '暂无新增';
  badge.className = 'crawl-badge' + (added > 0 ? ' new' : '');

  // 源数量随扩充增长，展示时优先列出可达且抓到节点的，
  // 避免前 6 个里混着多个「失败」把有效来源挤出可视区。
  const ordered = [...sources].sort((a, b) => {
    const rank = (s) => (s.ok && s.found > 0 ? 0 : s.ok ? 1 : 2);
    return rank(a) - rank(b);
  });
  $('#crawlSources').innerHTML = ordered
    .slice(0, 10)
    .map(
      (s) =>
        `<span class="src-chip ${s.ok ? '' : 'bad'}"><i></i>${esc(s.label)}${
          s.ok ? ` ${s.found || 0}` : ' 失败'
        }</span>`
    )
    .join('');

  const found = (d.discovered || []).slice(0, 4);
  $('#crawlFound').innerHTML = found.length
    ? found
        .map(
          (h) => `
      <div class="cf-row">
        <span class="cf-host">${esc(h.host)}</span>
        <span class="cf-tag">${h.source === 'reported' ? '用户上报' : 'AI 发现'}</span>
        <span class="cf-num">${
          h.speedBps ? speedText(h.speedBps) : h.status === 'removed' ? '已剔除' : '—'
        }</span>
      </div>`
        )
        .join('')
    : '';
}

/* ================= 网络检测 ================= */

/** 用图片探测测直连延迟：不受 CORS 限制，能真实反映浏览器到目标的连通性 */
function probeImage(url, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const img = new Image();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      img.onload = img.onerror = null;
      resolve({ ok, ms: Math.round(performance.now() - t0) });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      finish(true);
    };
    img.onerror = () => {
      clearTimeout(timer);
      // 请求失败不等于不可达（可能是 404/CORS），但只要 TCP/TLS 通了就会有响应
      finish(false);
    };
    img.src = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
  });
}

/** fetch + no-cors 兜底探测：能区分「连不上」与「连上但无权限」 */
async function probeFetch(url, timeoutMs) {
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch {
    return { ok: false, ms: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
  }
}

const NC_TARGETS = [
  { id: 'github', label: 'GitHub 主站', url: 'https://github.com/favicon.ico', probe: 'https://github.com/robots.txt' },
  { id: 'raw', label: 'Raw 文件', url: 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore', probe: 'https://raw.githubusercontent.com/robots.txt' },
  { id: 'assets', label: '静态资源 CDN', url: 'https://github.githubassets.com/favicons/favicon.svg', probe: 'https://github.githubassets.com/favicons/favicon.svg' },
];

function ncVerdict(tests) {
  const ok = tests.filter((t) => t.ok);
  const avg = ok.length ? Math.round(ok.reduce((s, t) => s + t.ms, 0) / ok.length) : 0;

  if (ok.length === 0) {
    return {
      level: 'bad',
      title: '无法直连 GitHub',
      desc: '当前网络到 GitHub 全部目标均无响应，建议使用本站加速节点或网页加速。',
      avg,
      okCount: 0,
    };
  }
  if (ok.length < tests.length) {
    return {
      level: 'warn',
      title: '部分域名不通',
      desc: `有 ${tests.length - ok.length} 个目标无法直连（常见于 raw 或 CDN 被单独阻断），建议下载资源时走加速节点。`,
      avg,
      okCount: ok.length,
    };
  }
  if (avg > 1500) {
    return {
      level: 'warn',
      title: '可直连但较慢',
      desc: `全部目标可达，平均首包 ${avg} ms，下载大文件建议配合加速节点。`,
      avg,
      okCount: ok.length,
    };
  }
  return {
    level: 'good',
    title: '可以直连',
    desc: `全部目标可达，平均响应 ${avg} ms，通常无需加速；如需更高下载速度仍可选用节点。`,
    avg,
    okCount: ok.length,
  };
}

/* ---------- 统计：数字滚动动画 ---------- */
const ncAnim = new WeakMap();

/** 数字从当前值平滑滚到目标值；带后缀时只对数字部分做动画 */
function countUp(el, to, opts = {}) {
  if (!el) return;
  const suffix = opts.suffix || '';
  const decimals = opts.decimals || 0;
  const from = Number(el.dataset.v || 0);
  const target = Number(to) || 0;
  el.dataset.v = String(target);

  if (ncAnim.has(el)) cancelAnimationFrame(ncAnim.get(el));
  if (from === target) {
    el.textContent = target.toFixed(decimals) + suffix;
    return;
  }

  const dur = 900;
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / dur);
    // easeOutCubic：起步快、收尾稳，数值平滑爬升而非瞬间跳变
    const e = 1 - Math.pow(1 - p, 3);
    const v = from + (target - from) * e;
    el.textContent = v.toFixed(decimals) + suffix;
    if (p < 1) ncAnim.set(el, requestAnimationFrame(step));
    else el.textContent = target.toFixed(decimals) + suffix;
  };
  ncAnim.set(el, requestAnimationFrame(step));
}

/** 环形图：三段弧按比例展开 */
function renderDonut(st) {
  const total = st.checks || 0;
  const C = 2 * Math.PI * 48; // r=48
  const segs = [
    ['#ncRingGood', st.direct || 0],
    ['#ncRingWarn', st.partial || 0],
    ['#ncRingBad', st.blocked || 0],
  ];

  let acc = 0;
  for (const [sel, val] of segs) {
    const el = $(sel);
    if (!el) continue;
    const frac = total ? val / total : 0;
    const len = frac * C;
    el.style.strokeDasharray = `${len} ${C - len}`;
    el.style.strokeDashoffset = String(-acc);
    acc += len;
  }
}

/** 近 7 天柱状趋势：每天一根，按可直连/不可直连堆叠 */
function renderTrend(st) {
  const box = $('#ncTrendChart');
  if (!box) return;

  const daily = st.daily || {};
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const row = daily[key] || { checks: 0, direct: 0, partial: 0, blocked: 0 };
    days.push({ key, label: `${d.getMonth() + 1}/${d.getDate()}`, ...row });
  }

  const max = Math.max(1, ...days.map((d) => d.checks || 0));
  box.innerHTML = days
    .map((d) => {
      const h = Math.round(((d.checks || 0) / max) * 100);
      const g = d.checks ? Math.round((d.direct / d.checks) * h) : 0;
      const w = d.checks ? Math.round((d.partial / d.checks) * h) : 0;
      const b = Math.max(0, h - g - w);
      return `
      <div class="nc-trend-col" title="${d.key}：${d.checks} 次">
        <div class="nc-trend-bars">
          <i class="good" style="height:${g}%"></i>
          <i class="warn" style="height:${w}%"></i>
          <i class="bad" style="height:${b}%"></i>
        </div>
        <span class="nc-trend-x">${d.label}</span>
      </div>`;
    })
    .join('');
}

function renderNcStats(st) {
  if (!st) return;

  const checks = st.checks || 0;
  const visitors = st.visitors || 0;
  const direct = st.direct || 0;
  const rate = checks ? Math.round((direct / checks) * 1000) / 10 : 0;
  const reach = checks ? Math.round(((direct + (st.partial || 0)) / checks) * 1000) / 10 : 0;

  const today = new Date().toISOString().slice(0, 10);
  const todayChecks = (st.daily && st.daily[today] && st.daily[today].checks) || 0;

  countUp($('#ncStatChecks'), checks);
  countUp($('#ncStatVisitors'), visitors);
  countUp($('#ncStatRate'), rate, { suffix: '%', decimals: 1 });
  countUp($('#ncTodayChecks'), todayChecks);
  countUp($('#ncReachRate'), reach, { suffix: '%', decimals: 1 });

  // 平均首包耗时：只统计有响应的检测，能反映整体网络质量
  countUp($('#ncAvgMs'), st.avgMs || 0, { suffix: ' ms' });

  for (const [id, v] of [
    ['#ncLegGood', direct],
    ['#ncLegWarn', st.partial || 0],
    ['#ncLegBad', st.blocked || 0],
  ]) {
    const el = $(id);
    if (el) el.textContent = String(v);
  }

  renderDonut(st);
  renderTrend(st);

  const hint = $('#ncStatsHint');
  if (hint && st.updatedAt) {
    hint.textContent = '更新于 ' + relTime(st.updatedAt);
  }
}

async function loadNcStats() {
  try {
    const r = await fetch('/api/netcheck/stats', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.ok) renderNcStats(j);
  } catch {
    /* 统计失败不影响检测 */
  }
}

async function runNetCheck() {
  const btn = $('#ncRun');
  const resultCard = $('#ncResultCard');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '检测中…';
  }
  $('#ncIp').textContent = '获取中…';

  // 1) 出口 IP（服务端回显，最可靠）
  let info = null;
  try {
    const r = await fetch('/api/netcheck', { cache: 'no-store' });
    info = await r.json();
    if (info && info.ok) {
      $('#ncIp').textContent = info.ip || '未知';
      const parts = [];
      if (info.healthyNodes) parts.push(`可用节点 ${info.healthyNodes}/${info.totalNodes}`);
      parts.push(`检测于 ${new Date(info.at).toLocaleTimeString('zh-CN', { hour12: false })}`);
      $('#ncSub').textContent = parts.join(' · ');
      const cp = $('#ncCopyIp');
      if (cp) cp.disabled = false;
    }
  } catch {
    $('#ncIp').textContent = '获取失败';
    $('#ncSub').textContent = '请检查网络后重试';
  }

  // 2) 直连质量：图片探测为主，失败再用 fetch 兜底确认
  const tests = [];
  for (const t of NC_TARGETS) {
    let res = await probeImage(t.url, 6000);
    if (!res.ok) {
      const alt = await probeFetch(t.probe, 5000);
      if (alt.ok) res = alt;
    }
    tests.push({ id: t.id, label: t.label, ok: res.ok, ms: res.ms });
  }

  const v = ncVerdict(tests);
  resultCard.hidden = false;

  $('#ncVerdict').className = 'nc-verdict ' + v.level;
  $('#ncVerdict').innerHTML = `
    <div class="nc-v-title">${esc(v.title)}</div>
    <div class="nc-v-desc">${esc(v.desc)}</div>`;

  $('#ncVerdictHint').textContent =
    v.okCount === tests.length ? `全部 ${tests.length} 项可达` : `${v.okCount}/${tests.length} 项可达`;

  $('#ncTests').innerHTML = tests
    .map(
      (t) => `
    <div class="nc-row">
      <span class="nc-dot ${t.ok ? 'ok' : 'bad'}"></span>
      <span class="nc-name">${esc(t.label)}</span>
      <span class="nc-time">${t.ok ? t.ms + ' ms' : '不可达'}</span>
    </div>`
    )
    .join('');

  const advice = [];
  if (v.level === 'good') {
    advice.push('可以直接打开 GitHub 与 raw 链接；下载大文件时若速度不理想，再到「加速」页选一个节点。');
  } else if (v.level === 'warn') {
    advice.push('部分目标不通或偏慢，推荐在「加速」页任选一个节点作为下载前缀。');
    advice.push('浏览仓库页面可直接用「网页」页的内嵌转发，无需额外配置。');
  } else {
    advice.push('当前网络无法直连 GitHub，建议：① 用「网页」页的内嵌转发查看仓库；② 在「加速」页复制节点前缀拼接下载链接。');
  }
  $('#ncAdvice').innerHTML = advice.map((a) => `<p>· ${esc(a)}</p>`).join('');

  // 上报结果用于统计（失败不打断用户流程）
  try {
    const rep = await fetch('/api/netcheck/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: v.level,
        okCount: v.okCount,
        total: tests.length,
        avgMs: v.avg,
      }),
    });
    const rj = await rep.json();
    if (rj && rj.ok && rj.stats) renderNcStats(rj.stats);
  } catch {
    /* ignore */
  }

  if (btn) {
    btn.disabled = false;
    btn.textContent = '重新检测';
  }
}

if ($('#ncRun')) {
  $('#ncRun').addEventListener('click', runNetCheck);
}
if ($('#ncCopyIp')) {
  $('#ncCopyIp').addEventListener('click', () => {
    const ip = ($('#ncIp').textContent || '').trim();
    if (ip && ip !== '检测中…' && ip !== '获取中…') copy(ip, '已复制 IP');
  });
}

/* ================= 站点入口：按当前域名标注所在站点 ================= */
const SITE_HOSTS = {
  primary: 'github-accel.orkestr.run',
  backup: 'github-go.wispbyte.app',
};
function markCurrentSite(host = String(location.hostname || '').toLowerCase()) {
  host = String(host || '').toLowerCase();
  $$('[data-site]').forEach((link) => {
    const isCurrent = SITE_HOSTS[link.dataset.site] === host;
    link.classList.toggle('is-current', isCurrent);
    const badge = link.querySelector('.sf-site-current');
    if (badge) badge.hidden = !isCurrent;
    if (isCurrent) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

/* ================= 启动 ================= */
markCurrentSite();
bindContrib();
loadState();
setInterval(() => {
  if (document.visibilityState === 'visible') loadState(true);
}, 20000);

// 停留在检测页时定时刷新统计，让新增的检测数据能以增长动画呈现
setInterval(() => {
  if (S.view === 'check' && document.visibilityState === 'visible') loadNcStats();
}, 30000);

// 页面重新可见时立即刷新
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  loadState(true);
  const auto = $('#monAuto');
  if (S.view === 'monitor' && (!auto || auto.checked)) loadMonitor();
});



