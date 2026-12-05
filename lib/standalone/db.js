'use strict';

/**
 * 独立部署的数据层（SQLite，Node 内置驱动，零外部依赖）
 *
 * 迁移自 WorkBuddy 云数据库的等价表结构：
 *   users / sessions / email_codes  —— 自有账号体系（替代云服务 Auth）
 *   admins / user_status            —— 权限与封禁
 *   feedbacks / feedback_replies     —— 业务数据
 *   proxy_tickets / data_sources     —— 路由票据与数据源配置
 *
 * 数据库文件位置由 DATA_DIR 控制，默认 ./data/app.db。
 */

const fs = require('fs');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  console.error('[db] 当前 Node 不支持 node:sqlite，请使用 Node 22.5+ 并加 --experimental-sqlite');
  throw e;
}

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_FILE = process.env.APP_DB || path.join(DATA_DIR, 'app.db');
const db = new DatabaseSync(DB_FILE);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  exp INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  exp INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admins (
  user_id TEXT PRIMARY KEY,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_status (
  user_id TEXT PRIMARY KEY,
  banned INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS feedbacks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  contact TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feedback_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id INTEGER NOT NULL REFERENCES feedbacks(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS proxy_tickets (
  ticket_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  exp TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS data_sources (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  url TEXT,
  kind TEXT NOT NULL DEFAULT 'page',
  enabled INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_feedbacks_owner ON feedbacks(owner_id);
CREATE INDEX IF NOT EXISTS idx_replies_feedback ON feedback_replies(feedback_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(exp);
`;

db.exec(SCHEMA);

/* ------------------------- 通用查询 ------------------------- */

const TABLE_COLUMNS = {
  users: ['id', 'email', 'password_hash', 'created_at'],
  sessions: ['token', 'user_id', 'exp', 'created_at'],
  email_codes: ['email', 'code', 'exp', 'used'],
  admins: ['user_id', 'note', 'created_at'],
  user_status: ['user_id', 'banned', 'reason', 'updated_at', 'updated_by'],
  feedbacks: ['id', 'owner_id', 'content', 'category', 'contact', 'status', 'created_at', 'updated_at'],
  feedback_replies: ['id', 'feedback_id', 'owner_id', 'content', 'status', 'created_at'],
  data_sources: ['id', 'label', 'url', 'kind', 'enabled', 'sort', 'updated_at', 'updated_by'],
  proxy_tickets: ['ticket_hash', 'owner_id', 'exp', 'created_at'],
};

function columnsOf(table) {
  const cols = TABLE_COLUMNS[table];
  if (!cols) throw new Error('未知表: ' + table);
  return cols;
}

function pick(obj, cols) {
  const out = {};
  for (const c of cols) if (obj[c] !== undefined) out[c] = obj[c];
  return out;
}

function buildWhere(filters) {
  const clauses = [];
  const params = [];
  for (const f of filters || []) {
    if (f.op === 'in') {
      const list = Array.isArray(f.value) ? f.value : [];
      if (!list.length) return { sql: '1=0', params: [] };
      clauses.push(`${f.column} IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    } else if (f.op === 'eq') {
      clauses.push(`${f.column} = ?`);
      params.push(f.value);
    } else if (f.op === 'gt') {
      clauses.push(`${f.column} > ?`);
      params.push(f.value);
    }
  }
  return { sql: clauses.length ? clauses.join(' AND ') : '1=1', params };
}

function selectRows(table, { columns, filters, order, limit } = {}) {
  const cols = columns && columns.length ? columns.filter((c) => columnsOf(table).includes(c)) : columnsOf(table);
  const where = buildWhere(filters);
  let sql = `SELECT ${cols.join(', ')} FROM ${table} WHERE ${where.sql}`;
  if (order) sql += ` ORDER BY ${order.column} ${order.desc ? 'DESC' : 'ASC'}`;
  if (limit) sql += ` LIMIT ${Number(limit)}`;
  return db.prepare(sql).all(...where.params);
}

function insertRow(table, row) {
  const cols = columnsOf(table);
  const data = pick(row, cols);
  const keys = Object.keys(data);
  if (!keys.length) throw new Error('没有可写入的字段');
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
  db.prepare(sql).run(...keys.map((k) => data[k]));
  return data;
}

function updateRows(table, row, filters) {
  const cols = columnsOf(table);
  const data = pick(row, cols);
  const keys = Object.keys(data);
  if (!keys.length) return 0;
  const where = buildWhere(filters);
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(',')} WHERE ${where.sql}`;
  const info = db.prepare(sql).run(...keys.map((k) => data[k]), ...where.params);
  return Number(info.changes || 0);
}

function deleteRows(table, filters) {
  const where = buildWhere(filters);
  const info = db.prepare(`DELETE FROM ${table} WHERE ${where.sql}`).run(...where.params);
  return Number(info.changes || 0);
}

function upsertRows(table, rows, conflictColumn) {
  const cols = columnsOf(table);
  let n = 0;
  for (const row of rows) {
    const data = pick(row, cols);
    const keys = Object.keys(data);
    const updates = keys.filter((k) => k !== conflictColumn).map((k) => `${k} = excluded.${k}`).join(', ');
    const sql =
      `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) ` +
      `ON CONFLICT(${conflictColumn}) DO ${updates ? 'UPDATE SET ' + updates : 'NOTHING'}`;
    db.prepare(sql).run(...keys.map((k) => data[k]));
    n += 1;
  }
  return n;
}

module.exports = {
  db,
  DB_FILE,
  DATA_DIR,
  TABLE_COLUMNS,
  selectRows,
  insertRow,
  updateRows,
  deleteRows,
  upsertRows,
};
