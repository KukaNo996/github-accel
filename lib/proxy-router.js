'use strict';

/**
 * 统一代理路由
 *
 *   GET /proxy?u=<目标地址>      主入口（路径式 /proxy/<目标> 同样支持）
 *   GET /api/proxy/stats|health|logs
 *
 * 设计要点：
 *  1. 目标白名单只允许 GitHub 页面与文件，避免成为开放代理（SSRF）。
 *  2. 网页请求由服务端抓取并重写；文件请求默认 302 到最优镜像，
 *     mode=stream 时由服务端流式转发，支持失败切换。
 *  3. 镜像评分综合健康状态、速度、延迟、历史成功率与当前在途请求；
 *     连续失败触发指数退避熔断，冷却后自动半开重试。
 *  4. 日志只保存 IP 哈希，不落原始地址；指标保存在进程内环形结构。
 */

const crypto = require('crypto');
const { request } = require('./net');
const config = require('./config');
const engine = require('./engine');
const webproxy = require('./webproxy');
const repo = require('./repo');
const userauth = require('./userauth');
const moderation = require('./moderation');
const { validateProxyResponse } = require('./response-validation');

let CFG = { ...config.proxy };

/**
 * 代理页内容安全策略：允许 https 图片/样式/字体，禁止脚本执行，
 * 允许同源 iframe 内嵌（站内网页视图依赖）。
 * /web 与 /proxy 共用，避免两条链路防护不一致。
 *
 * script-src / connect-src 显式写死为 'none'：与 default-src 的回退效果一致，
 * 但控制台报错会直接指向真正生效的指令，而不是“未显式设置，回退到 default-src”，
 * 便于区分「剥离漏网」与「策略本身禁止」两类问题。
 */
const WEB_CSP =
  "default-src 'none'; script-src 'none'; connect-src 'none'; img-src https: data:; style-src 'unsafe-inline' https: data:; font-src https: data:; media-src https:; frame-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

const WEB_HOSTS = new Set(['github.com', 'www.github.com', 'gist.github.com']);
const FILE_HOSTS = new Set([
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'gist.githubusercontent.com',
]);
const BINARY_RE =
  /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|exe|msi|dmg|pkg|deb|rpm|apk|jar|whl|iso|bin|pdf|png|jpe?g|gif|svg|webp|ico|mp4|webm|mp3|wav|woff2?|ttf|otf)(\?|#|$)/i;
const STATUS_SCORE = { fast: 1, ok: 0.85, slow: 0.45 };

function emptyMetrics() {
  return {
    total: 0,
    ok: 0,
    fail: 0,
    retries: 0,
    circuits: 0,
    bytes: 0,
    byType: {
      web: { total: 0, ok: 0, fail: 0, ms: 0 },
      file: { total: 0, ok: 0, fail: 0, ms: 0 },
    },
    byHost: new Map(),
    latencies: [],
  };
}

const state = {
  startedAt: new Date().toISOString(),
  inflight: new Map(),
  circuits: new Map(),
  logs: [],
  metrics: emptyMetrics(),
};

/* ------------------------- 基础工具 ------------------------- */

function configure(partial = {}) {
  CFG = { ...CFG, ...partial };
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (
    (Array.isArray(xf) ? xf[0] : String(xf || '').split(',')[0]).trim() ||
    (req.socket && req.socket.remoteAddress) ||
    'unknown'
  );
}

function ipHash(ip) {
  return crypto.createHash('sha256').update(String(ip) + '|proxy').digest('hex').slice(0, 12);
}

function timingEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function sendJson(res, code, body, requestId, extraHeaders = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
    ...(requestId ? { 'X-Request-Id': requestId } : {}),
    ...extraHeaders,
  });
  res.end(raw);
}

function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

/* ------------------------- 目标与类型 ------------------------- */

function classify(u) {
  const host = u.hostname.toLowerCase();
  const p = u.pathname;
  if (FILE_HOSTS.has(host)) return 'file';
  if (/\/releases\/download\//i.test(p)) return 'file';
  if (/\/archive\/refs\/(heads|tags)\//i.test(p)) return 'file';
  if (/^\/[^/]+\/[^/]+\/raw\//i.test(p)) return 'file';
  if (BINARY_RE.test(p)) return 'file';
  return 'web';
}

function parseTarget(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;

  // 兼容客户端常见拼接误差：
  //   u=/https://github.com/a/b   → 去掉前导斜杠
  //   u=prefix/https://github.com/a/b → 取出内嵌的完整 URL
  if (!/^https?:\/\//i.test(raw)) {
    const m = raw.match(/https?:\/\/[^\s]+/i);
    if (m) raw = m[0];
  }
  raw = raw.replace(/^\/+/, '');
  if (!raw) return null;

  if (raw.startsWith('//')) raw = 'https:' + raw;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw.replace(/^\/+/, '');

  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;
  u.protocol = 'https:';
  if (u.port === '80' || u.port === '443') u.port = '';

  const host = u.hostname.toLowerCase();
  if (!WEB_HOSTS.has(host) && !FILE_HOSTS.has(host)) return null;

  return { url: u.toString(), host, path: u.pathname + u.search, kind: classify(u) };
}

/* ------------------------- 鉴权 / 限流 ------------------------- */

function authorize(req, url) {
  if (!CFG.enabled) return { ok: false, code: 503, codeName: 'PROXY_DISABLED', error: '代理路由未启用' };

  const ip = clientIp(req);
  if (CFG.allowIps.length) {
    const hit = CFG.allowIps.some((p) => {
      const s = String(p);
      if (s.endsWith('*')) return ip.startsWith(s.slice(0, -1));
      if (s.endsWith('.')) return ip.startsWith(s);
      return ip === s;
    });
    if (!hit) return { ok: false, code: 403, codeName: 'IP_NOT_ALLOWED', error: '来源地址不在允许列表' };
  }

  const uid = String(url.searchParams.get('uid') || req.headers['x-proxy-uid'] || '').trim();
  const sig = String(url.searchParams.get('sig') || req.headers['x-proxy-sig'] || '').trim();

  // 全站免登录：代理不再强制要求 uid/sig。
  // 带有效凭证时仍记录真实用户；缺失或失效一律按匿名放行，避免旧链接失效。
  if (uid && sig && userauth.verifyCredential(uid, sig)) return { ok: true, uid: String(uid) };
  return { ok: true, uid: 'anon' };
}

const rateBuckets = new Map();

function allowRate(ip) {
  if (!CFG.rateLimitPerMin) return true;
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now > b.reset) {
    b = { count: 0, reset: now + 60_000 };
    rateBuckets.set(ip, b);
  }
  b.count += 1;
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return b.count <= CFG.rateLimitPerMin;
}

/* ------------------------- 设备指纹 / 设备限流 ------------------------- */

/**
 * 设备指纹来源优先级：
 *  1. 有效的服务端签名 cookie（HttpOnly，绑定设备 ID，服务端密钥签名，客户端无法伪造/轮换绕过）；
 *  2. 首次访问时请求头 X-Device-Id / 查询参数 did 中的合法设备 ID（前端用随机种子 + 浏览器特征哈希生成）；
 *  3. 以上都取不到，或 cookie 被篡改时，降级为 IP + User-Agent 哈希，保证直链下载/脚本客户端仍可用。
 *
 * 响应会下发签名 cookie；一旦客户端持有有效 cookie，后续请求头里的设备 ID 不再能覆盖它，
 * 从而避免“每次换一个随机设备 ID”绕过设备限流；完全不带 cookie 的脚本请求仍受 IP 级限流兜底。
 */
const DEVICE_COOKIE = 'gha_did';
const DEVICE_COOKIE_MAX_AGE_SEC = 180 * 24 * 60 * 60;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

function readCookie(req, name) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const value = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return '';
}

function signDeviceCookie(did) {
  const exp = Date.now() + DEVICE_COOKIE_MAX_AGE_SEC * 1000;
  const sig = userauth.signSession('device:' + did, exp);
  return { exp, value: `${did}.${exp}.${sig}` };
}

function verifyDeviceCookie(raw) {
  const parts = String(raw || '').split('.');
  if (parts.length !== 3) return '';
  const [did, exp, sig] = parts;
  if (!DEVICE_ID_RE.test(did)) return '';
  if (!userauth.verifySession('device:' + did, exp, sig)) return '';
  return did;
}

function setDeviceCookie(res, did) {
  if (!did || !res || typeof res.setHeader !== 'function' || res.headersSent) return;
  const { value } = signDeviceCookie(did);
  const cookie = `${DEVICE_COOKIE}=${value}; Path=/; Max-Age=${DEVICE_COOKIE_MAX_AGE_SEC}; HttpOnly; SameSite=Lax`;
  const prev = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  if (Array.isArray(prev)) res.setHeader('Set-Cookie', [...prev, cookie]);
  else if (prev) res.setHeader('Set-Cookie', [String(prev), cookie]);
  else res.setHeader('Set-Cookie', cookie);
}

function candidateDeviceId(req, url) {
  const h = (req && req.headers) || {};
  const raw =
    h['x-device-id'] ||
    h['x-device-fingerprint'] ||
    (url && url.searchParams.get('did')) ||
    (url && url.searchParams.get('device_id')) ||
    (url && url.searchParams.get('device')) ||
    '';
  const v = String(Array.isArray(raw) ? raw[0] : raw || '').trim();
  return DEVICE_ID_RE.test(v) ? v : '';
}

function fallbackDeviceKey(req) {
  const ip = clientIp(req);
  const ua = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 256);
  const h = crypto.createHash('sha256').update(ip + '|' + ua + '|proxy-device').digest('hex').slice(0, 32);
  return 'ipua:' + h;
}

function hashDeviceKey(did) {
  return 'dev:' + crypto.createHash('sha256').update(did).digest('hex').slice(0, 32);
}

function resolveDevice(req, url) {
  const rawCookie = readCookie(req, DEVICE_COOKIE);
  if (rawCookie) {
    const fromCookie = verifyDeviceCookie(rawCookie);
    if (fromCookie) {
      return { key: hashDeviceKey(fromCookie), source: 'cookie', setCookieDid: '' };
    }
    // 签名不符或已过期：不信任请求携带的候选 ID，本次按 IP+UA 兜底计数；
    // 若候选格式合法则补发正确签名 cookie，正常浏览器下一个请求即可恢复设备维度。
    const candidate = candidateDeviceId(req, url);
    return { key: fallbackDeviceKey(req), source: 'fallback-invalid-cookie', setCookieDid: candidate };
  }
  const candidate = candidateDeviceId(req, url);
  if (candidate) {
    return { key: hashDeviceKey(candidate), source: 'client', setCookieDid: candidate };
  }
  return { key: fallbackDeviceKey(req), source: 'fallback', setCookieDid: '' };
}

const DEVICE_MAP_LIMIT = 5000;
const deviceBuckets = new Map();
const deviceStates = new Map();

function pruneDeviceMaps(now) {
  const cleanup = (map, isExpired) => {
    if (map.size <= DEVICE_MAP_LIMIT) return;
    for (const [k, v] of map) {
      if (isExpired(v, now)) map.delete(k);
      if (map.size <= DEVICE_MAP_LIMIT) break;
    }
    while (map.size > DEVICE_MAP_LIMIT) {
      const first = map.keys().next();
      if (first.done) break;
      map.delete(first.value);
    }
  };
  cleanup(deviceBuckets, (v, t) => !v || t > (v.reset || 0));
  const violationWindow = Math.max(1000, Number(CFG.deviceViolationWindowMs || 60_000));
  cleanup(deviceStates, (v, t) => {
    if (!v) return true;
    if (v.blockedUntil && v.blockedUntil > t) return false;
    return !v.violations || !v.violations.some((ts) => t - ts <= violationWindow);
  });
}

/**
 * 消耗一次设备限流额度并返回判定结果。
 *  - 正常放行：{ ok: true, limit, remaining, resetAt }
 *  - 超出每分钟阈值：{ ok: false, code: 'DEVICE_RATE_LIMITED', retryAfterSec, ... }
 *  - 违规窗口内达到封禁阈值：进入封禁并返回 { ok: false, code: 'DEVICE_BLOCKED', retryAfterSec, blockedUntil }
 *  - 封禁期内：所有请求直接拒绝，不再递增违规次数；到期后自动清空状态恢复。
 */
function checkDeviceRate(deviceKey) {
  const limit = Math.max(0, Number(CFG.deviceRateLimitPerMin || 0));
  if (!limit) return { ok: true, limit: 0, remaining: Infinity };

  const now = Date.now();
  const blockMs = Math.max(1, Number(CFG.deviceBlockMs || 5 * 60_000));
  const violationsNeeded = Math.max(1, Number(CFG.deviceBlockViolations || 3));
  const violationWindow = Math.max(1, Number(CFG.deviceViolationWindowMs || 60_000));
  const key = String(deviceKey || '');

  let st = deviceStates.get(key);
  if (st && st.blockedUntil) {
    if (now < st.blockedUntil) {
      const retryAfterSec = Math.max(1, Math.ceil((st.blockedUntil - now) / 1000));
      return {
        ok: false,
        code: 'DEVICE_BLOCKED',
        blocked: true,
        error: `该设备已被暂时限制访问，请 ${retryAfterSec} 秒后重试`,
        retryAfterSec,
        limit,
        violations: 0,
        blockedUntil: st.blockedUntil,
      };
    }
    // 封禁到期：清空封禁与违规记录，并丢弃旧窗口计数，保证下一次请求恢复正常。
    st.blockedUntil = 0;
    st.violations = [];
    deviceStates.set(key, st);
    deviceBuckets.delete(key);
  }

  let b = deviceBuckets.get(key);
  if (!b || now > b.reset) {
    b = { count: 0, reset: now + 60_000 };
    deviceBuckets.set(key, b);
  }
  b.count += 1;

  if (b.count <= limit) {
    pruneDeviceMaps(now);
    return {
      ok: true,
      limit,
      remaining: limit - b.count,
      resetAt: b.reset,
    };
  }

  // 超限：记录一次违规，窗口内达到阈值后短时封禁
  st = st || { violations: [], blockedUntil: 0 };
  st.violations = (st.violations || []).filter((ts) => now - ts <= violationWindow);
  st.violations.push(now);
  const violations = st.violations.length;

  if (violations >= violationsNeeded) {
    st.blockedUntil = now + blockMs;
    st.violations = [];
    deviceStates.set(key, st);
    // 封禁开始时重置分钟窗口，封禁结束后从干净状态恢复
    deviceBuckets.delete(key);
    pruneDeviceMaps(now);
    const retryAfterSec = Math.max(1, Math.ceil(blockMs / 1000));
    return {
      ok: false,
      code: 'DEVICE_BLOCKED',
      blocked: true,
      error: `该设备多次超出访问频率限制，已被暂时限制，请 ${retryAfterSec} 秒后重试`,
      retryAfterSec,
      limit,
      violations,
      blockedUntil: st.blockedUntil,
    };
  }

  deviceStates.set(key, st);
  pruneDeviceMaps(now);
  const retryAfterSec = Math.max(1, Math.ceil((b.reset - now) / 1000));
  return {
    ok: false,
    code: 'DEVICE_RATE_LIMITED',
    blocked: false,
    error: `请求过于频繁，请 ${retryAfterSec} 秒后重试`,
    retryAfterSec,
    limit,
    violations,
    resetAt: b.reset,
  };
}

function consumeDownloadLimit(req, url) {
  const device = resolveDevice(req, url);
  const decision = checkDeviceRate(device.key);
  return { ...decision, device };
}

function peekDownloadLimit(req, url) {
  const device = resolveDevice(req, url);
  const limit = Math.max(0, Number(CFG.deviceRateLimitPerMin || 0));
  const now = Date.now();
  const st = deviceStates.get(device.key);
  if (st && st.blockedUntil && now < st.blockedUntil) {
    const retryAfterSec = Math.max(1, Math.ceil((st.blockedUntil - now) / 1000));
    return {
      ok: true,
      allowed: false,
      blocked: true,
      code: 'DEVICE_BLOCKED',
      error: `该设备已被暂时限制访问，请 ${retryAfterSec} 秒后重试`,
      retryAfterSec,
      limit,
      blockedUntil: st.blockedUntil,
      deviceSource: device.source,
    };
  }
  const b = deviceBuckets.get(device.key);
  if (limit && b && now <= b.reset && b.count >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((b.reset - now) / 1000));
    return {
      ok: true,
      allowed: false,
      blocked: false,
      code: 'DEVICE_RATE_LIMITED',
      error: `请求过于频繁，请 ${retryAfterSec} 秒后重试`,
      retryAfterSec,
      limit,
      resetAt: b.reset,
      deviceSource: device.source,
    };
  }
  return {
    ok: true,
    allowed: true,
    blocked: false,
    code: '',
    retryAfterSec: 0,
    limit,
    remaining: limit && b && now <= b.reset ? Math.max(0, limit - b.count) : limit,
    deviceSource: device.source,
  };
}

function enforceDownloadLimit(req, res, url) {
  const result = consumeDownloadLimit(req, url);
  if (result.device && result.device.setCookieDid) setDeviceCookie(res, result.device.setCookieDid);
  return result;
}

function sendRateLimited(res, decision, requestId) {
  const retryAfterSec = Math.max(1, Number(decision.retryAfterSec || 1));
  return sendJson(
    res,
    429,
    {
      ok: false,
      code: decision.code || 'DEVICE_RATE_LIMITED',
      error: decision.error || `请求过于频繁，请 ${retryAfterSec} 秒后重试`,
      retryAfterSec,
      retryAfter: retryAfterSec,
      limit: decision.limit || CFG.deviceRateLimitPerMin || 0,
      blocked: Boolean(decision.blocked),
      ...(decision.blockedUntil ? { blockedUntil: new Date(decision.blockedUntil).toISOString() } : {}),
      requestId,
    },
    requestId,
    {
      'Retry-After': String(retryAfterSec),
      'X-RateLimit-Limit': String(decision.limit || CFG.deviceRateLimitPerMin || 0),
      'X-RateLimit-Remaining': '0',
    }
  );
}

/* ------------------------- 评分 / 熔断 ------------------------- */

function successRate(h) {
  if (!h.checks) return 0.6;
  return clamp01((h.okChecks || 0) / h.checks);
}

function scoreHost(h, kind, now = Date.now()) {
  const statusScore = STATUS_SCORE[h.status];
  if (!statusScore) return -1;
  if (kind === 'web' && !h.webOk) return -1;
  if (kind === 'file' && h.kind !== 'download' && h.kind !== 'both') return -1;

  pruneLegacyCircuits();
  const circuit = state.circuits.get(h.host);
  if (circuit && circuit.until > now) return -1;

  const speed = clamp01(Math.log10((h.speedBps || 0) + 1) / Math.log10(5 * 1024 * 1024));
  const latency = clamp01(1 - Math.min(h.latencyMs || 4000, 4000) / 4000);
  const inflight = state.inflight.get(h.host) || 0;
  const load = 1 / (1 + inflight);

  const score =
    0.32 * statusScore + 0.28 * speed + 0.18 * successRate(h) + 0.12 * latency + 0.1 * load;

  return score * (h.status === 'slow' ? 0.6 : 1);
}

function candidates(kind, limit = 8) {
  const now = Date.now();
  pruneLegacyCircuits();
  return engine.state.hosts
    .map((h) => ({ h, score: scoreHost(h, kind, now) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.h);
}

/** 旧版本把合法 200 误记为失败时产生的无效错误（如 “HTTP 200”“direct:200”） */
function isSpuriousSuccessError(err) {
  const s = String(err || '').trim();
  return /^(?:(?:direct|[^:\s]+):)?\s*(?:HTTP\s+)?200$/i.test(s);
}

/** 清理历史遗留的误熔断状态：只删除由 200 误判产生的记录，不影响真实失败 */
function pruneLegacyCircuits() {
  for (const [host, c] of state.circuits) {
    if (c && isSpuriousSuccessError(c.lastError)) state.circuits.delete(host);
  }
}

function noteFailure(host, err) {
  if (!host || host === 'direct') return;
  if (isSpuriousSuccessError(err)) return;
  pruneLegacyCircuits();
  const c = state.circuits.get(host) || { failures: 0, until: 0, lastError: '' };
  c.failures += 1;
  c.lastError = String(err || '').slice(0, 160);
  if (c.failures >= CFG.circuitFailures) {
    const exponent = Math.min(c.failures - CFG.circuitFailures, 4);
    const backoff = Math.min(CFG.circuitCooldownMs * 2 ** exponent, 5 * 60 * 1000);
    c.until = Date.now() + backoff;
    state.metrics.circuits += 1;
  }
  state.circuits.set(host, c);
}

function noteSuccess(host) {
  if (host) state.circuits.delete(host);
}

/* ------------------------- 指标 / 日志 ------------------------- */

function bumpHost(map, host, ok, ms) {
  const h = map.get(host) || { total: 0, ok: 0, fail: 0, ms: 0, lastAt: null };
  h.total += 1;
  if (ok) h.ok += 1;
  else h.fail += 1;
  h.ms += Math.max(0, ms || 0);
  h.lastAt = new Date().toISOString();
  map.set(host, h);
}

function record(entry) {
  const m = state.metrics;
  const type = entry.type === 'file' ? 'file' : 'web';
  const ms = Math.max(0, entry.ms || 0);

  m.total += 1;
  if (entry.ok) m.ok += 1;
  else m.fail += 1;
  m.retries += Math.max(0, (entry.attempts || 1) - 1);
  m.bytes += entry.bytes || 0;

  m.byType[type].total += 1;
  if (entry.ok) m.byType[type].ok += 1;
  else m.byType[type].fail += 1;
  m.byType[type].ms += ms;

  m.latencies.push(ms);
  if (m.latencies.length > 500) m.latencies.shift();
  bumpHost(m.byHost, entry.host || 'none', Boolean(entry.ok), ms);

  const item = {
    at: new Date().toISOString(),
    id: entry.id,
    ip: ipHash(entry.ip || ''),
    type,
    mode: entry.mode || '',
    target: String(entry.target || '').slice(0, 300),
    host: entry.host || '',
    attempts: entry.attempts || 1,
    ms,
    ok: Boolean(entry.ok),
    bytes: entry.bytes || 0,
    error: entry.error ? String(entry.error).slice(0, 200) : '',
  };

  state.logs.push(item);
  if (state.logs.length > CFG.logLimit) state.logs.splice(0, state.logs.length - CFG.logLimit);

  if (!item.ok) {
    console.warn(`[proxy] ${item.type} fail host=${item.host || '-'} ${item.ms}ms ${item.error}`);
  }
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  // 用 ceil 而不是 floor：样本很少时（如 2 条）也能取到接近上界的值，
  // 避免 P95 被误报成最小值。
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function stats() {
  pruneLegacyCircuits();
  const m = state.metrics;
  const byHost = [...m.byHost.entries()]
    .map(([host, v]) => ({
      host,
      total: v.total,
      ok: v.ok,
      fail: v.fail,
      avgMs: v.total ? Math.round(v.ms / v.total) : 0,
      lastAt: v.lastAt,
    }))
    .sort((a, b) => b.total - a.total);

  return {
    ok: true,
    startedAt: state.startedAt,
    uptimeSec: Math.round((Date.now() - new Date(state.startedAt).getTime()) / 1000),
    config: {
      enabled: CFG.enabled,
      authRequired: true,
      authMode: 'user-credential',
      allowIps: CFG.allowIps.length,
      rateLimitPerMin: CFG.rateLimitPerMin,
      deviceRateLimitPerMin: CFG.deviceRateLimitPerMin,
      deviceBlockViolations: CFG.deviceBlockViolations,
      deviceViolationWindowMs: CFG.deviceViolationWindowMs,
      deviceBlockMs: CFG.deviceBlockMs,
      retry: CFG.retry,
      preferDirect: CFG.preferDirect,
    },
    totals: {
      total: m.total,
      ok: m.ok,
      fail: m.fail,
      retries: m.retries,
      circuits: m.circuits,
      bytes: m.bytes,
    },
    byType: m.byType,
    byHost,
    latency: {
      avgMs: m.latencies.length
        ? Math.round(m.latencies.reduce((a, b) => a + b, 0) / m.latencies.length)
        : 0,
      p95Ms: percentile(m.latencies, 0.95),
      samples: m.latencies.length,
    },
    circuits: [...state.circuits.entries()]
      .filter(([, c]) => c.until)
      .map(([host, c]) => ({
        host,
        failures: c.failures,
        until: new Date(c.until).toISOString(),
        lastError: c.lastError,
      })),
  };
}

function health() {
  const web = candidates('web', 100);
  const file = candidates('file', 100);
  const count = (list, st) => list.filter((h) => h.status === st).length;

  const result = {
    ok: web.length > 0 || file.length > 0,
    enabled: CFG.enabled,
    authRequired: true,
    authMode: 'user-credential',
    targets: { web: [...WEB_HOSTS], file: [...FILE_HOSTS] },
    web: {
      available: web.length,
      fast: count(web, 'fast'),
      ok: count(web, 'ok'),
      slow: count(web, 'slow'),
    },
    file: {
      available: file.length,
      fast: count(file, 'fast'),
      ok: count(file, 'ok'),
      slow: count(file, 'slow'),
    },
    circuits: stats().circuits,
    engineUpdatedAt: engine.state.updatedAt || null,
  };
  return result;
}

function logs(limit = 50) {
  const n = Math.max(1, Math.min(Number(limit) || 50, CFG.logLimit));
  return { ok: true, total: state.logs.length, items: state.logs.slice(-n) };
}

/* ------------------------- 网页抓取 ------------------------- */

const webCache = new Map();
const WEB_CACHE_TTL = 4 * 60 * 1000;

function webCacheGet(target) {
  const hit = webCache.get(target);
  if (hit && Date.now() - hit.at < WEB_CACHE_TTL) return hit.value;
  if (hit) webCache.delete(target);
  return null;
}

function webCacheSet(target, value) {
  webCache.set(target, { at: Date.now(), value });
  if (webCache.size > 120) {
    for (const k of [...webCache.keys()].slice(0, 40)) webCache.delete(k);
  }
}

async function fetchWeb(target) {
  const cached = webCacheGet(target);
  if (cached) return { ...cached, attempts: 0, cached: true };

  const errors = [];
  let tries = 0;
  const WEB_OPTS = {
    maxBytes: 3.5 * 1024 * 1024,
    keepBody: 3.5 * 1024 * 1024,
    timeoutMs: CFG.webTimeoutMs,
  };

  /**
   * 校验并构造结果：
   *   - HTML：改写后由代理页渲染（保持原有行为）；
   *   - git / JSON / 纯文本等合法非 HTML：原样透传，保留 Content-Type，
   *     不能当 HTML rewrite，更不能因为「不是 HTML 或不够 5000 字节」误判失败。
   */
  const accept = (r, host, rewriteHost, attempts) => {
    const verdict = validateProxyResponse(r, target);
    if (!verdict.ok) return { ok: false, error: verdict.error || '响应校验失败' };
    if (verdict.kind === 'html') {
      return {
        ok: true,
        result: { kind: 'html', html: webproxy.rewrite(verdict.body, rewriteHost), host, attempts },
      };
    }
    return {
      ok: true,
      result: {
        kind: verdict.kind,
        body: Buffer.from(verdict.body, 'utf8'),
        contentType: verdict.contentType || 'application/octet-stream',
        host,
        attempts,
      },
    };
  };

  if (CFG.preferDirect) {
    tries += 1;
    const r = await request(target, WEB_OPTS);
    const checked = accept(r, 'direct', '', tries);
    if (checked.ok) {
      if (checked.result.kind === 'html') webCacheSet(target, checked.result);
      return checked.result;
    }
    errors.push(`direct:${checked.error}`);
  }

  const list = candidates('web').slice(0, CFG.retry + 1);
  for (const h of list) {
    tries += 1;
    state.inflight.set(h.host, (state.inflight.get(h.host) || 0) + 1);
    try {
      const r = await request(h.baseUrl.replace(/\/+$/, '') + '/' + target, WEB_OPTS);
      const checked = accept(r, h.host, h.host, tries);
      if (checked.ok) {
        noteSuccess(h.host);
        if (checked.result.kind === 'html') webCacheSet(target, checked.result);
        return checked.result;
      }
      const err = checked.error;
      noteFailure(h.host, err);
      errors.push(`${h.host}:${err}`);
    } catch (e) {
      noteFailure(h.host, e.message);
      errors.push(`${h.host}:${e.message}`);
    } finally {
      const n = (state.inflight.get(h.host) || 1) - 1;
      if (n > 0) state.inflight.set(h.host, n);
      else state.inflight.delete(h.host);
    }
  }

  throw new Error('网页代理不可用（' + (errors.join('；') || '无可用镜像') + '）');
}

/* ------------------------- 文件代理 ------------------------- */

function pickFile(target) {
  const list = candidates('file', 1);
  if (!list.length) throw new Error('暂无可用文件加速镜像');
  const h = list[0];
  return { host: h.host, url: h.baseUrl.replace(/\/+$/, '') + '/' + target };
}

function pipeDone(up, res) {
  return new Promise((resolve, reject) => {
    up.res.on('end', resolve);
    up.res.on('error', reject);
    res.on('close', () => {
      if (!res.writableEnded) up.req.destroy();
      resolve();
    });
  });
}

async function streamFile(target, res) {
  const list = candidates('file').slice(0, CFG.retry + 1);
  if (!list.length) throw new Error('暂无可用文件加速镜像');
  let lastErr = '';
  let attempts = 0;

  for (const h of list) {
    attempts += 1;
    const url = h.baseUrl.replace(/\/+$/, '') + '/' + target;
    state.inflight.set(h.host, (state.inflight.get(h.host) || 0) + 1);
    let up;
    try {
      up = await repo.openStream(url, 3, CFG.streamTimeoutMs);
      const code = up.res.statusCode || 0;
      const ctype = String(up.res.headers['content-type'] || '');
      const isHtml = /^text\/html/i.test(ctype);
      const expectHtml = /\.html?($|\?)/i.test(target);
      const declaredLen = up.res.headers['content-length'];
      if (code !== 200 || (isHtml && !expectHtml) || declaredLen === '0') {
        up.res.resume();
        up.req.destroy();
        if (code !== 200) lastErr = `HTTP ${code}`;
        else if (isHtml && !expectHtml) lastErr = 'HTTP 200 镜像返回了 HTML 错误页面';
        else lastErr = 'HTTP 200 响应正文为空';
        noteFailure(h.host, lastErr);
        continue;
      }

      const name = decodeURIComponent(target.split('?')[0].split('/').pop() || 'download');
      const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      res.writeHead(200, {
        'Content-Type': ctype || 'application/octet-stream',
        ...(up.res.headers['content-length']
          ? { 'Content-Length': up.res.headers['content-length'] }
          : {}),
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
        'X-Proxy-Type': 'file',
        'X-Proxy-Mode': 'stream',
        'X-Proxy-Host': h.host,
        'X-Proxy-Attempts': String(attempts),
      });

      let bytes = 0;
      up.res.on('data', (c) => {
        bytes += c.length;
      });
      up.res.pipe(res);
      await pipeDone(up, res);
      noteSuccess(h.host);
      return { host: h.host, attempts, bytes };
    } catch (e) {
      lastErr = e.message || '连接失败';
      noteFailure(h.host, lastErr);
      try {
        if (up && up.req) up.req.destroy();
      } catch {
        /* 已关闭 */
      }
    } finally {
      const n = (state.inflight.get(h.host) || 1) - 1;
      if (n > 0) state.inflight.set(h.host, n);
      else state.inflight.delete(h.host);
    }
  }

  throw new Error('文件下载失败（' + (lastErr || '无可用镜像') + '）');
}

/* ------------------------- 主入口 ------------------------- */

async function handle(req, res, url) {
  const id = crypto.randomBytes(4).toString('hex');
  const started = Date.now();
  const ip = clientIp(req);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: '仅支持 GET / HEAD', requestId: id }, id);
  }

  const auth = authorize(req, url);
  if (!auth.ok) {
    const body = { ok: false, code: auth.codeName || 'PROXY_DENIED', error: auth.error, requestId: id };
    if (auth.loginRequired) {
      body.loginRequired = true;
      body.loginHint = '回到站点首页完成邮箱登录后，页面会自动生成带用户标识的代理链接。';
    }
    return sendJson(res, auth.code, body, id);
  }
  // 下载/加速请求：按设备指纹限流 + 违规封禁（仅作用于代理/下载入口，普通接口不受影响）
  const deviceGate = enforceDownloadLimit(req, res, url);
  if (!deviceGate.ok) {
    return sendRateLimited(res, deviceGate, id);
  }
  if (!allowRate(ip)) {
    return sendJson(
      res,
      429,
      {
        ok: false,
        code: 'IP_RATE_LIMITED',
        error: '请求过于频繁，请稍后再试',
        retryAfterSec: 60,
        retryAfter: 60,
        requestId: id,
      },
      id,
      { 'Retry-After': '60' }
    );
  }

  // 目标来源：u/url 参数优先；其次支持路径式写法 /proxy/https://github.com/...
  // （部分客户端只接受「基地址 + 原链接」的拼接方式，无法使用 &u=）
  let rawTarget = url.searchParams.get('u') || url.searchParams.get('url') || url.searchParams.get('q');
  if (!rawTarget) {
    const m = url.pathname.match(/^\/proxy\/(.+)$/);
    if (m) {
      try {
        rawTarget = decodeURIComponent(m[1]);
      } catch {
        rawTarget = m[1];
      }
    }
  }

  const target = parseTarget(rawTarget);
  if (!target) {
    return sendJson(
      res,
      400,
      {
        ok: false,
        error:
          '缺少或无法识别目标地址。可用 /proxy?u=<目标>，或路径式 /proxy/<目标>，目标仅限 github.com 页面、raw、Release 与归档地址',
        requestId: id,
      },
      id
    );
  }

  // 内容审核：命中敏感规则的仓库与页面一律拒绝，且不进入镜像选路
  const seg = String(target.path || '').split('/').filter(Boolean);
  const verdict = moderation.inspect({
    fullName: seg.length >= 2 ? seg[0] + '/' + seg[1] : '',
    owner: seg[0] || '',
    name: seg[1] || '',
    url: target.url,
  });
  if (verdict.blocked) {
    return sendJson(
      res,
      403,
      {
        ok: false,
        code: 'CONTENT_BLOCKED',
        error: `该内容不符合本站收录规范，已屏蔽（${verdict.reason || verdict.category || '命中审核规则'}）`,
        requestId: id,
      },
      id
    );
  }

  const asked = url.searchParams.get('type') || 'auto';
  if (!['auto', 'web', 'file'].includes(asked)) {
    return sendJson(res, 400, { ok: false, error: 'type 仅支持 auto/web/file', requestId: id }, id);
  }
  if (asked !== 'auto' && asked !== target.kind) {
    return sendJson(
      res,
      400,
      { ok: false, error: `目标实际类型为 ${target.kind}，与 type 参数不一致`, requestId: id },
      id
    );
  }

  const type = target.kind;
  const mode = type === 'file' ? (url.searchParams.get('mode') === 'stream' ? 'stream' : 'redirect') : 'rewrite';

  // 探测模式（前端 &check=1）：必须返回 JSON，不能回 HTML。
  // 历史缺陷：/proxy 忽略 check 直接回页面，前端 r.json() 解析失败，
  // 于是「页面其实已渲染」却提示「网页加速不可用，已切换文件模式」。
  if (url.searchParams.get('check')) {
    if (type !== 'web') {
      return sendJson(
        res,
        200,
        { ok: true, type, via: 'direct', cached: false, note: '目标为文件，按直链处理', requestId: id },
        id
      );
    }
    try {
      const page = await renderWebPage(target.url);
      return sendJson(
        res,
        200,
        { ok: true, type, via: page.host, target: target.url, attempts: page.attempts, cached: page.cached, requestId: id },
        id
      );
    } catch (e) {
      const blocked = e && e.code === 'CONTENT_BLOCKED';
      return sendJson(
        res,
        blocked ? 403 : 502,
        { ok: false, type, code: blocked ? 'CONTENT_BLOCKED' : undefined, error: e.message || '页面抓取失败', requestId: id },
        id
      );
    }
  }

  try {
    if (req.method === 'HEAD') {
      if (type !== 'file') {
        return sendJson(res, 405, { ok: false, error: '网页代理不支持 HEAD 请求', requestId: id }, id);
      }
      const pick = pickFile(target.url);
      res.writeHead(302, {
        Location: pick.url,
        'Cache-Control': 'no-store',
        'X-Proxy-Type': 'file',
        'X-Proxy-Mode': 'redirect',
        'X-Proxy-Host': pick.host,
        'X-Proxy-Request-Id': id,
      });
      res.end();
      record({
        id,
        ip,
        type,
        mode: 'redirect',
        target: target.url,
        host: pick.host,
        attempts: 1,
        ms: Date.now() - started,
        ok: true,
      });
      return;
    }

    if (type === 'web') {
      const page = await fetchWeb(target.url);
      if (page.kind !== 'html') {
        // git Smart HTTP / JSON / 纯文本等：原样透传，禁止按 HTML 改写
        const raw = Buffer.isBuffer(page.body) ? page.body : Buffer.from(page.body || '', 'utf8');
        res.writeHead(200, {
          'Content-Type': page.contentType || 'application/octet-stream',
          'Content-Length': raw.length,
          'Cache-Control': 'no-store',
          'X-Proxy-Type': 'web',
          'X-Proxy-Mode': 'passthrough',
          'X-Proxy-Host': page.host,
          'X-Proxy-Attempts': String(page.attempts),
          'X-Proxy-Request-Id': id,
        });
        res.end(raw);
        record({
          id,
          ip,
          type,
          mode: 'passthrough',
          target: target.url,
          host: page.host,
          attempts: page.attempts,
          ms: Date.now() - started,
          ok: true,
          bytes: raw.length,
        });
        return;
      }
      const body = Buffer.from(page.html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        // 与 /web 保持一致：允许 https 图片/样式/字体，禁止脚本，
        // 防止被代理页面变成 XSS 载体；同源 iframe 内嵌依赖 frame-ancestors 'self'。
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': WEB_CSP,
        'X-Proxy-Type': 'web',
        'X-Proxy-Mode': 'rewrite',
        'X-Proxy-Host': page.host,
        'X-Proxy-Attempts': String(page.attempts),
        'X-Proxy-Cache': page.cached ? 'hit' : 'miss',
        'X-Proxy-Request-Id': id,
      });
      res.end(body);
      record({
        id,
        ip,
        type,
        mode: 'rewrite',
        target: target.url,
        host: page.host,
        attempts: page.attempts,
        ms: Date.now() - started,
        ok: true,
        bytes: body.length,
      });
      return;
    }

    if (mode === 'stream') {
      const r = await streamFile(target.url, res);
      record({
        id,
        ip,
        type,
        mode,
        target: target.url,
        host: r.host,
        attempts: r.attempts,
        ms: Date.now() - started,
        ok: true,
        bytes: r.bytes,
      });
      return;
    }

    const pick = pickFile(target.url);
    res.writeHead(302, {
      Location: pick.url,
      'Cache-Control': 'no-store',
      'X-Proxy-Type': 'file',
      'X-Proxy-Mode': 'redirect',
      'X-Proxy-Host': pick.host,
      'X-Proxy-Request-Id': id,
    });
    res.end();
    record({
      id,
      ip,
      type,
      mode,
      target: target.url,
      host: pick.host,
      attempts: 1,
      ms: Date.now() - started,
      ok: true,
    });
  } catch (e) {
    const err = e.message || '代理失败';
    record({
      id,
      ip,
      type,
      mode,
      target: target.url,
      host: '',
      attempts: 1,
      ms: Date.now() - started,
      ok: false,
      error: err,
    });
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: err, requestId: id }, id);
    else res.destroy();
  }
}

/* ------------------------- 测试辅助 ------------------------- */

/**
 * 供 /web 复用的网页渲染入口：
 * 与 /p 走同一套镜像评分、失败切换与结果缓存，避免两条链路行为分叉。
 */
async function renderWebPage(target) {
  // 与 /proxy 保持同一审核口径：网页视图不得成为绕过审核的入口
  const t = parseTarget(target);
  if (t) {
    const seg = String(t.path || '').split('/').filter(Boolean);
    const verdict = moderation.inspect({
      fullName: seg.length >= 2 ? seg[0] + '/' + seg[1] : '',
      owner: seg[0] || '',
      name: seg[1] || '',
      url: t.url,
    });
    if (verdict.blocked) {
      const err = new Error(`该内容不符合本站收录规范，已屏蔽（${verdict.reason || verdict.category || '命中审核规则'}）`);
      err.code = 'CONTENT_BLOCKED';
      throw err;
    }
  }

  const page = await fetchWeb(target);
  const isHtml = page.kind === 'html';
  return {
    html: isHtml ? page.html : null,
    body: isHtml ? Buffer.from(page.html, 'utf8') : page.body,
    contentType: isHtml ? 'text/html; charset=utf-8' : page.contentType || 'application/octet-stream',
    passthrough: !isHtml,
    kind: page.kind,
    host: page.host,
    attempts: page.attempts,
    cached: Boolean(page.cached),
  };
}

function resetForTest() {
  state.circuits.clear();
  state.inflight.clear();
  state.logs.length = 0;
  state.metrics = emptyMetrics();
  rateBuckets.clear();
  deviceBuckets.clear();
  deviceStates.clear();
  webCache.clear();
}

module.exports = {
  handle,
  stats,
  health,
  logs,
  parseTarget,
  classify,
  scoreHost,
  candidates,
  authorize,
  configure,
  noteFailure,
  noteSuccess,
  validateProxyResponse,
  isSpuriousSuccessError,
  resetForTest,
  clientIp,
  renderWebPage,
  resolveDevice,
  checkDeviceRate,
  consumeDownloadLimit,
  peekDownloadLimit,
  enforceDownloadLimit,
  sendRateLimited,
  WEB_CSP,
};
