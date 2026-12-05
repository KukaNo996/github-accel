'use strict';

/**
 * 站点运行期数据读取（独立部署版）
 *
 * 原先通过云端 PostgREST 读取管理员、封禁与数据源配置，迁移后统一改读本地 SQLite，
 * 保留 async 签名与返回结构，调用方无需调整。
 */

const store = require('./standalone/db');
const auth = require('./standalone/auth');
const catalog = require('./catalog');

/** 当前生效的数据源配置；配置为空时回退内置清单 */
async function activeSources() {
  let rows = [];
  try {
    rows = store.selectRows('data_sources', {
      filters: [{ column: 'enabled', op: 'eq', value: 1 }],
      order: { column: 'sort', desc: false },
      limit: 200,
    });
  } catch (e) {
    console.warn('[appdb] 数据源读取失败，回退内置清单:', e && e.message);
  }

  if (!rows.length) return catalog.CRAWL_SOURCES.map((s) => ({ ...s, fromConfig: false }));

  return rows.map((r) => ({
    id: String(r.id),
    label: String(r.label || r.id),
    url: r.url || '',
    kind: r.kind || 'page',
    search: r.kind === 'search',
    fromConfig: true,
  }));
}

/** 管理员 id 集合 */
async function adminUids() {
  try {
    const rows = store.selectRows('admins', { limit: 500 });
    return { ok: true, set: new Set(rows.map((r) => String(r.user_id))) };
  } catch {
    return { ok: false, set: new Set() };
  }
}

/** 用户封禁状态 */
async function userStatus(uid) {
  const id = String(uid || '').trim();
  if (!id) return { ok: false, banned: false };
  const info = auth.bannedInfo(id);
  return { ok: true, banned: info.banned, reason: info.reason };
}

function invalidate() {
  /* 本地库无需缓存失效 */
}

module.exports = { activeSources, adminUids, userStatus, invalidate };
