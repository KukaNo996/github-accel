'use strict';

/**
 * 独立部署的 HTTP 接口层
 *
 * 提供两组接口：
 *   1. /api/auth/*   自有账号：注册、登录、登出、当前用户、改密
 *   2. /api/db/:table  PostgREST 风格的通用数据接口（子集）
 *
 * 权限完全在服务端判定（相当于把云端的行级策略搬回本地），
 * 前端只提交查询，不参与授权决策。
 */

const auth = require('./auth');
const store = require('./db');

const ADMIN_ONLY = new Set(['admins', 'user_status', 'data_sources']);

const SELF_INSERT = new Set(['feedbacks', 'proxy_tickets']);

function json(res, code, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function parseQuery(url) {
  const filters = [];
  let columns = null;
  let order = null;
  let limit = 0;

  url.searchParams.forEach((value, key) => {
    if (key === 'select') {
      columns = value === '*' ? null : value.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (key === 'order') {
      const [col, dir] = value.split('.');
      order = { column: col, desc: dir === 'desc' };
    } else if (key === 'limit') {
      limit = Math.min(500, Math.max(0, Number(value) || 0));
    } else if (value.startsWith('eq.')) {
      filters.push({ column: key, op: 'eq', value: value.slice(3) });
    } else if (value.startsWith('in.(') && value.endsWith(')')) {
      filters.push({ column: key, op: 'in', value: value.slice(4, -1).split(',').map((s) => s.trim()) });
    } else if (value.startsWith('gt.')) {
      filters.push({ column: key, op: 'gt', value: value.slice(3) });
    }
  });

  return { columns, filters, order, limit };
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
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

async function bodyJson(req) {
  const raw = await readBody(req);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/* ------------------------- 数据权限 ------------------------- */


/* ------------------------- 匿名账号 ------------------------- */
const ANON_USER = { id: 'u_anon', email: 'anon@local', password_hash: null };

function anonUser() {
  try {
    const rows = store.selectRows('users', {
      columns: ['id', 'email'],
      filters: [{ column: 'id', op: 'eq', value: ANON_USER.id }],
      limit: 1,
    });
    if (!rows.length) store.insertRow('users', ANON_USER);
  } catch {
    /* 已存在或写入失败时直接返回内存对象，读写仍按 uid 过滤 */
  }
  return ANON_USER;
}

function canRead(table, user) {
  if (!user) return false;
  if (ADMIN_ONLY.has(table)) return auth.isAdmin(user.id);
  if (table === 'feedbacks') return true; // 具体行在下面按归属过滤
  if (table === 'feedback_replies') return true;
  if (table === 'proxy_tickets') return true;
  return false;
}

function scopeRead(table, user, filters) {
  const admin = auth.isAdmin(user.id);
  if (table === 'proxy_tickets' && !admin) {
    return [...filters, { column: 'owner_id', op: 'eq', value: user.id }];
  }
  if (table === 'feedbacks' && !admin) {
    return [...filters, { column: 'owner_id', op: 'eq', value: user.id }];
  }
  if (table === 'feedback_replies' && !admin) {
    // 只允许看自己反馈下的回复
    const mine = store.selectRows('feedbacks', {
      columns: ['id'],
      filters: [{ column: 'owner_id', op: 'eq', value: user.id }],
    });
    const ids = mine.map((r) => r.id);
    if (!ids.length) return [{ column: 'feedback_id', op: 'in', value: [-1] }];
    return [...filters, { column: 'feedback_id', op: 'in', value: ids }];
  }
  return filters;
}

/* ------------------------- 路由 ------------------------- */

async function handle(req, res, url) {
  const pathname = url.pathname;

  /* ---- 账号 ---- */

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const token = cookieToken(req);
    const user = token ? auth.userBySession(token) : null;
    if (!user) return json(res, 200, { ok: true, signedIn: false });
    return json(res, 200, { ok: true, signedIn: true, user: auth.publicUser(user) });
  }

  // 注册功能已停用：全站免登录，不再创建新账号
  if (pathname === '/api/auth/register') {
    return json(res, 410, { ok: false, code: 'REGISTER_DISABLED', error: '注册功能已停用，本站所有功能免登录使用' });
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const body = (await bodyJson(req)) || {};
    const r = auth.login(body.email, body.password);
    if (!r.ok) return json(res, 401, { ok: false, code: r.code, error: r.error });
    return json(
      res,
      200,
      { ok: true, user: auth.publicUser(r.user) },
      { 'Set-Cookie': sessionCookie(r.session.token) },
    );
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    auth.destroySession(cookieToken(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
  }

  if (pathname === '/api/auth/password' && req.method === 'POST') {
    const token = cookieToken(req);
    const user = token ? auth.userBySession(token) : null;
    if (!user) return json(res, 401, { ok: false, error: '请先登录' });
    const body = (await bodyJson(req)) || {};
    const r = auth.changePassword(user.id, body.oldPassword, body.newPassword);
    if (!r.ok) return json(res, 400, { ok: false, code: r.code, error: r.error });
    return json(res, 200, { ok: true });
  }

  /* ---- 数据 ---- */

  if (pathname.startsWith('/api/db/')) {
    const table = decodeURIComponent(pathname.slice('/api/db/'.length));
    if (!store.TABLE_COLUMNS[table]) return json(res, 404, { error: { message: '未知表: ' + table } });

    // 全站免登录：无会话时落到共享的匿名账号，保证反馈等功能匿名可用
    const token = cookieToken(req);
    const user = (token ? auth.userBySession(token) : null) || anonUser();

    const st = auth.bannedInfo(user.id);
    if (st.banned) return json(res, 403, { error: { message: '账号已被限制访问', code: 'USER_BANNED' } });

    if (!canRead(table, user)) {
      return json(res, 403, { error: { message: '无权访问该资源', code: 'FORBIDDEN' } });
    }

    const q = parseQuery(url);
    const admin = auth.isAdmin(user.id);

    if (req.method === 'GET') {
      const filters = scopeRead(table, user, q.filters);
      try {
        const rows = store.selectRows(table, { columns: q.columns, filters, order: q.order, limit: q.limit || 200 });
        return json(res, 200, { data: rows, error: null });
      } catch (e) {
        return json(res, 400, { data: null, error: { message: e.message } });
      }
    }

    if (req.method === 'POST') {
      const body = await bodyJson(req);
      if (!body) return json(res, 400, { data: null, error: { message: '请求体不是合法 JSON' } });

      const rows = Array.isArray(body) ? body : [body];

      if (SELF_INSERT.has(table)) {
        rows.forEach((r) => {
          r.owner_id = user.id;
        });
      } else if (!admin) {
        return json(res, 403, { data: null, error: { message: '需要管理员权限', code: 'FORBIDDEN' } });
      }

      const conflict = url.searchParams.get('on_conflict');
      try {
        if (conflict) {
          const n = store.upsertRows(table, rows, conflict);
          return json(res, 200, { data: rows, error: null, count: n });
        }
        for (const r of rows) store.insertRow(table, r);
        return json(res, 201, { data: rows, error: null, count: rows.length });
      } catch (e) {
        return json(res, 400, { data: null, error: { message: e.message } });
      }
    }

    if (req.method === 'PATCH') {
      const body = (await bodyJson(req)) || {};
      if (table === 'feedbacks' && !admin) {
        return json(res, 403, { data: null, error: { message: '需要管理员权限', code: 'FORBIDDEN' } });
      }
      if (!admin && ADMIN_ONLY.has(table)) {
        return json(res, 403, { data: null, error: { message: '需要管理员权限', code: 'FORBIDDEN' } });
      }
      try {
        const n = store.updateRows(table, body, q.filters);
        return json(res, 200, { data: [], error: null, count: n });
      } catch (e) {
        return json(res, 400, { data: null, error: { message: e.message } });
      }
    }

    if (req.method === 'DELETE') {
      if (!admin) return json(res, 403, { data: null, error: { message: '需要管理员权限', code: 'FORBIDDEN' } });
      try {
        const n = store.deleteRows(table, q.filters);
        return json(res, 200, { data: [], error: null, count: n });
      } catch (e) {
        return json(res, 400, { data: null, error: { message: e.message } });
      }
    }

    return json(res, 405, { error: { message: '不支持的方法' } });
  }

  return false;
}

/* ------------------------- Cookie ------------------------- */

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

function cookieToken(req) {
  return parseCookies(req.headers.cookie)[auth.SESSION_COOKIE] || '';
}

function sessionCookie(token) {
  const maxAge = Math.floor(auth.SESSION_TTL_MS / 1000);
  return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; SameSite=Lax; HttpOnly`;
}

function clearSessionCookie() {
  return `${auth.SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly`;
}

module.exports = {
  handle,
  cookieToken,
  sessionCookie,
  clearSessionCookie,
  parseCookies,
};
