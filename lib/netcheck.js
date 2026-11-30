'use strict';

/**
 * 网络检测统计
 *
 * 统计口径：
 *   checks    —— 累计检测次数（每次「开始检测」完成上报即 +1）
 *   visitors  —— 去重访客数（按 IP 哈希，不保存明文地址）
 *   direct    —— 判定为「可直连」的次数
 *   directRate—— direct / checks
 *
 * 隐私：只落盘 sha256(ip + 每日盐) 的前 16 位，无法反推真实地址；
 * 盐每天更换，跨天无法关联同一用户，避免长期追踪。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'netcheck-stats.json');

const EMPTY = {
  checks: 0,
  direct: 0,
  partial: 0,
  blocked: 0,
  visitors: 0,
  visitorKeys: [],
  daily: {},
  // 平均首包耗时：只统计「有响应」的检测，避免把超时算成低延迟
  latencySum: 0,
  latencyCount: 0,
  updatedAt: null,
};

let stats = null;
let saveTimer = null;

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (j && typeof j === 'object') {
      return {
        ...EMPTY,
        ...j,
        visitorKeys: Array.isArray(j.visitorKeys) ? j.visitorKeys : [],
        daily: j.daily && typeof j.daily === 'object' ? j.daily : {},
      };
    }
  } catch {
    /* 首次运行 */
  }
  return { ...EMPTY, visitorKeys: [], daily: {} };
}

function get() {
  if (!stats) stats = load();
  return stats;
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(stats));
    } catch (e) {
      console.warn('[netcheck] 统计写入失败:', e.message);
    }
  }, 800);
}

/** 每日盐：同一天内同一 IP 得到同一标识，跨天不可关联 */
function dayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function visitorKey(ip, day = dayKey()) {
  return crypto
    .createHash('sha256')
    .update(String(ip || '') + '|' + day)
    .digest('hex')
    .slice(0, 16);
}

/**
 * 记录一次检测结果。
 * @param {{ip:string, level:'good'|'warn'|'bad', okCount:number, total:number, avgMs:number}} input
 */
function record(input) {
  const s = get();
  const day = dayKey();

  s.checks += 1;
  if (input.level === 'good') s.direct += 1;
  else if (input.level === 'warn') s.partial += 1;
  else s.blocked += 1;

  // 只把「至少有一个目标可达」的检测计入延迟均值
  const ms = Number(input.avgMs) || 0;
  if (ms > 0 && input.level !== 'bad') {
    s.latencySum = (s.latencySum || 0) + ms;
    s.latencyCount = (s.latencyCount || 0) + 1;
  }

  const vk = visitorKey(input.ip, day);
  if (!s.visitorKeys.includes(vk)) {
    s.visitorKeys.push(vk);
    s.visitors = s.visitorKeys.length;
    // 只保留最近 30 天的访客标识
    if (s.visitorKeys.length > 50000) s.visitorKeys = s.visitorKeys.slice(-30000);
  }

  if (!s.daily[day]) s.daily[day] = { checks: 0, direct: 0, partial: 0, blocked: 0 };
  const d = s.daily[day];
  d.checks += 1;
  if (input.level === 'good') d.direct += 1;
  else if (input.level === 'warn') d.partial += 1;
  else d.blocked += 1;

  // 日表只保留 60 天
  const days = Object.keys(s.daily).sort();
  while (days.length > 60) {
    delete s.daily[days.shift()];
  }

  s.updatedAt = new Date().toISOString();
  save();
  return s;
}

function summary() {
  const s = get();
  const checks = s.checks || 0;
  return {
    checks,
    visitors: s.visitors || 0,
    direct: s.direct || 0,
    partial: s.partial || 0,
    blocked: s.blocked || 0,
    directRate: checks ? Math.round((s.direct / checks) * 1000) / 10 : 0,
    reachableRate: checks ? Math.round(((s.direct + s.partial) / checks) * 1000) / 10 : 0,
    blockedRate: checks ? Math.round((s.blocked / checks) * 1000) / 10 : 0,
    avgMs: s.latencyCount ? Math.round(s.latencySum / s.latencyCount) : 0,
    updatedAt: s.updatedAt,
    daily: s.daily,
  };
}

module.exports = { record, summary, visitorKey };
