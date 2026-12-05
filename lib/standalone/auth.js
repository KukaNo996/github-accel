'use strict';

/**
 * 独立账号体系（替代 WorkBuddy 云服务 Auth）
 *
 * - 邮箱 + 密码注册与登录，密码用 scrypt 加盐哈希；
 * - 会话为随机令牌，存库并下发 HttpOnly Cookie；
 * - 管理员由 admins 表决定；环境变量 ADMIN_EMAILS 可预置，
 *   首次注册的用户在没有管理员时自动成为管理员，便于冷启动；
 * - 封禁状态存 user_status，登录与每次请求都会检查。
 */

const crypto = require('crypto');
const store = require('./db');

const SESSION_COOKIE = 'ga_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 160;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1];
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(String(password), salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function findUserByEmail(email) {
  const rows = store.selectRows('users', { filters: [{ column: 'email', op: 'eq', value: normEmail(email) }], limit: 1 });
  return rows[0] || null;
}

function findUserById(id) {
  const rows = store.selectRows('users', { filters: [{ column: 'id', op: 'eq', value: id }], limit: 1 });
  return rows[0] || null;
}

function adminEmails() {
  return String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => normEmail(s))
    .filter(Boolean);
}

function isAdmin(userId) {
  if (!userId) return false;
  const rows = store.selectRows('admins', { filters: [{ column: 'user_id', op: 'eq', value: userId }], limit: 1 });
  return rows.length > 0;
}

function bannedInfo(userId) {
  if (!userId) return { banned: false, reason: '' };
  const rows = store.selectRows('user_status', { filters: [{ column: 'user_id', op: 'eq', value: userId }], limit: 1 });
  const row = rows[0];
  return { banned: Boolean(row && row.banned), reason: (row && row.reason) || '' };
}

function bootstrapAdmin(user) {
  if (!user) return false;
  const preconfigured = adminEmails();
  if (preconfigured.length) {
    if (preconfigured.includes(normEmail(user.email)) && !isAdmin(user.id)) {
      store.insertRow('admins', { user_id: user.id, note: 'ADMIN_EMAILS' });
      return true;
    }
    return false;
  }
  const has = store.selectRows('admins', { limit: 1 });
  if (!has.length) {
    store.insertRow('admins', { user_id: user.id, note: '首个注册用户' });
    return true;
  }
  return false;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = Date.now() + SESSION_TTL_MS;
  store.insertRow('sessions', { token, user_id: userId, exp });
  return { token, exp };
}

function userBySession(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  const rows = store.selectRows('sessions', { filters: [{ column: 'token', op: 'eq', value: t }], limit: 1 });
  const row = rows[0];
  if (!row) return null;
  if (Number(row.exp) < Date.now()) {
    store.deleteRows('sessions', [{ column: 'token', op: 'eq', value: t }]);
    return null;
  }
  return findUserById(row.user_id);
}

function destroySession(token) {
  const t = String(token || '').trim();
  if (!t) return;
  store.deleteRows('sessions', [{ column: 'token', op: 'eq', value: t }]);
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    admin: isAdmin(user.id),
    banned: bannedInfo(user.id).banned,
  };
}

/** 注册：邮箱 + 密码；首个用户自动成为管理员 */
function register(email, password) {
  const mail = normEmail(email);
  if (!validEmail(mail)) return { ok: false, code: 'INVALID_EMAIL', error: '邮箱格式不正确' };
  const pw = String(password || '');
  if (pw.length < 8) return { ok: false, code: 'WEAK_PASSWORD', error: '密码至少 8 位' };
  if (findUserByEmail(mail)) return { ok: false, code: 'EMAIL_TAKEN', error: '该邮箱已注册，请直接登录' };

  const user = { id: 'u_' + crypto.randomBytes(8).toString('hex'), email: mail, password_hash: hashPassword(pw) };
  store.insertRow('users', user);
  bootstrapAdmin(user);
  return { ok: true, user };
}

/** 登录：邮箱 + 密码 */
function login(email, password) {
  const user = findUserByEmail(email);
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    return { ok: false, code: 'INVALID_CREDENTIALS', error: '邮箱或密码不正确' };
  }
  const st = bannedInfo(user.id);
  if (st.banned) {
    return { ok: false, code: 'USER_BANNED', error: st.reason ? `账号已被限制访问：${st.reason}` : '账号已被限制访问' };
  }
  return { ok: true, user, session: createSession(user.id) };
}

function changePassword(userId, oldPassword, newPassword) {
  const user = findUserById(userId);
  if (!user) return { ok: false, code: 'NOT_FOUND', error: '用户不存在' };
  if (user.password_hash && !verifyPassword(oldPassword, user.password_hash)) {
    return { ok: false, code: 'INVALID_CREDENTIALS', error: '原密码不正确' };
  }
  if (String(newPassword || '').length < 8) return { ok: false, code: 'WEAK_PASSWORD', error: '新密码至少 8 位' };
  store.updateRows('users', { password_hash: hashPassword(newPassword) }, [{ column: 'id', op: 'eq', value: userId }]);
  return { ok: true };
}

module.exports = {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  normEmail,
  findUserByEmail,
  findUserById,
  isAdmin,
  bannedInfo,
  createSession,
  userBySession,
  destroySession,
  publicUser,
  register,
  login,
  changePassword,
  nowIso,
};
