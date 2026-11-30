'use strict';

/**
 * 持久化：本地 JSON 快照（保证进程重启后不丢状态）
 *       + 云数据库同步（WorkBuddy 云服务，公开只读 + 内部令牌写入）
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');
const config = require('./config');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {
    /* ignore */
  }
}

function load() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.hosts)) return parsed;
  } catch {
    /* 首次启动没有快照，正常 */
  }
  return null;
}

let saveTimer = null;
let pendingState = null;

function save(state) {
  ensureDir();
  pendingState = state;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const snapshot = pendingState;
    pendingState = null;
    if (!snapshot) return;
    try {
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(snapshot));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      console.warn('[store] 本地快照写入失败:', e.message);
    }
  }, 1500);
}

/** 调用云数据库的写入函数（令牌校验在函数内部完成） */
function pushCloud(payload) {
  return new Promise((resolve) => {
    const { endpoint, publishableKey, ingestToken, rpc } = config.cloud;
    if (!endpoint || !publishableKey) return resolve({ ok: false, error: 'cloud-not-configured' });

    let u;
    try {
      u = new URL(`${endpoint}/.cloud/database/rest/v1/rpc/${rpc}`);
    } catch {
      return resolve({ ok: false, error: 'bad-endpoint' });
    }

    const body = Buffer.from(
      JSON.stringify({ p_token: ingestToken, p_payload: payload }),
      'utf8'
    );

    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method: 'POST',
        rejectUnauthorized: false,
        timeout: 20000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          apikey: publishableKey,
          Authorization: `Bearer ${publishableKey}`,
          Origin: process.env.APP_ORIGIN || endpoint,
          'User-Agent': 'github-accel-engine/1.0',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').slice(0, 400);
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          resolve({ ok, status: res.statusCode, body: ok ? '' : text });
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.write(body);
    req.end();
  });
}

module.exports = { load, save, pushCloud, STATE_FILE, DATA_DIR };
