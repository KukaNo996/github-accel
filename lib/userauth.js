'use strict';

/**
 * 本地签名工具：只做 HMAC 摘要与会话签名，不依赖任何外部服务。
 *
 * 代理入口已改为免登录放行，这里保留的签名能力仅用于：
 *  1. 识别带有效签名的历史代理链接（可选，缺失时按匿名处理）；
 *  2. 会话 cookie 的签名校验。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./datadir');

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

function signSession(uid, exp) {
  return crypto.createHmac('sha256', loadSecret()).update('session:' + uid + ':' + exp).digest('base64url');
}

function verifySession(uid, exp, sig) {
  const t = Number(exp);
  if (!uid || !sig || !Number.isFinite(t) || t < Date.now()) return false;
  return safeEqual(signSession(uid, exp), sig);
}

module.exports = { signUid, verifyCredential, signSession, verifySession };
