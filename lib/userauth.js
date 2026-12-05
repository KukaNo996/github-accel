'use strict';

/**
 * 代理鉴权：WorkBuddy 云服务用户身份 + 本地 HMAC 签名
 *
 * 规则：
 *  1. 只有代理路由（/proxy）需要登录，其余接口本模块完全不参与。
 *  2. 用户先通过云服务邮箱验证码登录，前端拿到 access token。
 *  3. 前端用 access token 换一次代理凭据（uid + sig），签名由服务端密钥生成。
 *  4. 代理链接携带 uid + sig；缺任意一个直接拒绝。
 *
 * access token 本身不入链，避免把可长期使用的会话令牌贴进可分享的链接里；
 * 链接里只有用户唯一标识与该标识的签名摘要。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./datadir');

// 云服务公开配置（publishableKey 仅标识应用，服务端还会做 Origin 精确校验）
const ENV_ENDPOINT = String(process.env.CLOUD_ENDPOINT || '').replace(/\/+$/, '');
// 账号校验固定走应用公开域名：它就是云服务登记的唯一 Origin，
// 不受部署环境可能残留的环境变量影响（注入的内部地址会与令牌签发方不一致）。
const BUILTIN_ENDPOINT = 'https://accelerate-navigation.app.workbuddy.host';
const CLOUD_ENDPOINT = BUILTIN_ENDPOINT;
const BUILTIN_KEY = 'wbpk_9aqT1octdDatvZbLrNS8Ng_h0ZFEN3aTmtYmOibkbXTgc9ua5lNAFDU';
const CLOUD_KEY = BUILTIN_KEY;
const USER_ME_PATH = '/.cloud/auth/v1/user/me';

/* ------------------------- 签名密钥 ------------------------- */

const SECRET_FILE = path.join(DATA_DIR, 'proxy-sign-secret.json');
let cachedSecret = '';

function loadSecret() {
  if (cachedSecret) return cachedSecret;

  const fromEnv = String(process.env.PROXY_SIGN_SECRET || '').trim();
  if (fromEnv.length >= 16) {
    cachedSecret = fromEnv;
    return cachedSecret;
  }

  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.secret === 'string' && parsed.secret.length >= 32) {
      cachedSecret = parsed.secret;
      return cachedSecret;
    }
  } catch {
    /* 首次启动或文件损坏，下面重新生成 */
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, JSON.stringify({ secret: generated, createdAt: new Date().toISOString() }), { mode: 0o600 });
  } catch (e) {
    console.warn('[auth] 签名密钥落盘失败，本次进程内使用临时密钥:', e && e.message);
  }
  cachedSecret = generated;
  return cachedSecret;
}

/* ------------------------- 签名 / 校验 ------------------------- */

function signUid(uid) {
  return crypto.createHmac('sha256', loadSecret()).update('proxy:' + uid).digest('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** 校验代理凭据：uid 非空且签名匹配 */
function verifyCredential(uid, sig) {
  if (!uid || !sig) return false;
  if (typeof uid !== 'string' || uid.length < 4 || uid.length > 128) return false;
  return safeEqual(signUid(uid), sig);
}

/* ------------------------- 云服务令牌校验 ------------------------- */

const USER_ID_KEYS = ['id', 'uid', 'user_id', 'sub', 'userId'];

function pickUserId(body) {
  if (!body || typeof body !== 'object') return '';
  const nested = body.user && typeof body.user === 'object' ? body.user : null;
  for (const key of USER_ID_KEYS) {
    if (typeof body[key] === 'string' && body[key]) return body[key];
    if (nested && typeof nested[key] === 'string' && nested[key]) return nested[key];
  }
  return '';
}

const https = require('https');

/** 原生 HTTPS 请求：绕开高层 fetch 对请求头的处理，确保 Origin 原样发出 */
function httpsGetJson(target, headers, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let u;
    try {
      u = new URL(target);
    } catch {
      return finish({ status: 0, error: 'bad-url' });
    }
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          data += c;
        });
        res.on('end', () => finish({ status: res.statusCode, text: data }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish({ status: 0, error: e && e.message }));
    req.end();
  });
}

/**
 * 用 access token 向云服务数据面确认身份。
 * 该接口要求 Origin 与登记域名完全一致（缺 Origin 会被判为「其他客户端」），
 * 因此这里用原生请求保证头部不被中间层改写，并依次尝试两种形态自证。
 * 返回 { ok: true, uid, email } 或 { ok: false, reason, detail }
 */
async function callUserMe(token, withOrigin) {
  const headers = {
    'x-wb-webapp-access-key': CLOUD_KEY,
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
    'User-Agent': 'github-accel-auth/1.0',
  };
  if (withOrigin) {
    headers.Origin = CLOUD_ENDPOINT;
    headers.Referer = CLOUD_ENDPOINT + '/';
  }

  const res = await httpsGetJson(CLOUD_ENDPOINT + USER_ME_PATH, headers, 10_000);
  if (!res.status) return { status: 0, error: 'unreachable: ' + (res.error || '') };
  if (res.status === 401 || res.status === 403) {
    let detail = '';
    try {
      const j = JSON.parse(res.text);
      detail = [j.error, j.error_description].filter(Boolean).join(': ');
    } catch {
      detail = 'HTTP ' + res.status;
    }
    return { status: res.status, error: detail };
  }
  if (res.status !== 200) return { status: res.status, error: 'HTTP ' + res.status };

  try {
    return { status: 200, body: JSON.parse(res.text) };
  } catch {
    return { status: 200, error: 'bad-json' };
  }
}

async function resolveUser(accessToken) {
  const token = String(accessToken || '').trim();
  if (!token) return { ok: false, reason: 'missing-token' };

  const first = await callUserMe(token, true);
  let hit = first;
  let usedOrigin = true;

  if (!hit.body) {
    const second = await callUserMe(token, false);
    if (second.body) {
      hit = second;
      usedOrigin = false;
    } else {
      const notes = ['with-origin=' + (first.status || 'ERR'), 'no-origin=' + (second.status || 'ERR')];
      const detail = [first.error || second.error, notes.join(' / ')].filter(Boolean).join('；');
      if (first.status === 0 || second.status === 0) {
        return { ok: false, reason: 'cloud-unreachable', detail };
      }
      const authFail = first.status === 401 || first.status === 403 || second.status === 401 || second.status === 403;
      return { ok: false, reason: authFail ? 'invalid-session' : 'cloud-error', detail, status: first.status };
    }
  }

  const body = hit.body;
  const uid = pickUserId(body);
  if (!uid) return { ok: false, reason: 'no-identity', detail: '响应无用户标识' };

  const email = (body && (body.email || (body.user && body.user.email))) || '';
  if (usedOrigin) console.warn('[userauth] 仅带 Origin 的形态校验成功');
  return { ok: true, uid, email: String(email) };
}

/* ------------------------- 票据核验（绕过出网 Origin 限制） ------------------------- */

/**
 * 登录成功后，前端会把「随机票据的 SHA-256」写入云数据库 proxy_tickets，
 * 明文票据只在此刻交给服务端。服务端用哈希查库拿到归属用户：
 *  - 出网只走数据库 REST（不校验 Origin），不受云端反代改写请求头的影响；
 *  - 库里只有哈希，即使被读取也无法反推出可用的票据。
 * 返回 { ok, uid } 或 { ok:false, reason, detail }
 */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

async function resolveTicket(ticket) {
  const raw = String(ticket || '').trim();
  if (!/^[a-f0-9]{32,128}$/i.test(raw)) return { ok: false, reason: 'ticket-invalid', detail: '票据格式不符' };

  const hash = sha256Hex(raw);
  const target =
    CLOUD_ENDPOINT + '/.cloud/database/rest/v1/proxy_tickets?ticket_hash=eq.' + hash + '&select=owner_id,exp&limit=1';

  const res = await httpsGetJson(
    target,
    {
      'x-wb-webapp-access-key': CLOUD_KEY,
      Accept: 'application/json',
      'User-Agent': 'github-accel-auth/1.0',
    },
    10_000,
  );

  if (!res.status) return { ok: false, reason: 'cloud-unreachable', detail: 'unreachable: ' + (res.error || '') };
  if (res.status !== 200) return { ok: false, reason: 'cloud-error', detail: 'HTTP ' + res.status + ' ' + (res.text || '').slice(0, 120) };

  let rows;
  try {
    rows = JSON.parse(res.text);
  } catch {
    return { ok: false, reason: 'cloud-error', detail: 'bad-json' };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, reason: 'ticket-invalid', detail: '票据不存在或已失效' };

  const row = rows[0];
  const uid = String(row.owner_id || '');
  if (!uid) return { ok: false, reason: 'no-identity', detail: '票据未绑定用户' };

  const exp = row.exp ? new Date(row.exp).getTime() : 0;
  if (!exp || exp < Date.now()) return { ok: false, reason: 'ticket-invalid', detail: '票据已过期' };

  return { ok: true, uid };
}

/** 会话 Cookie 的签名：服务端据此在页面请求上识别用户，用于封禁拦截 */
function signSession(uid, exp) {
  return crypto.createHmac('sha256', loadSecret()).update('session:' + uid + ':' + exp).digest('base64url');
}

function verifySession(uid, exp, sig) {
  const t = Number(exp);
  if (!uid || !sig || !Number.isFinite(t) || t < Date.now()) return false;
  return safeEqual(signSession(uid, exp), sig);
}

module.exports = { signUid, verifyCredential, resolveUser, resolveTicket, signSession, verifySession, CLOUD_ENDPOINT, ENV_ENDPOINT, CLOUD_KEY };
