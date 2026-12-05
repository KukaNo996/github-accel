'use strict';

/**
 * 镜像上报（两类能力独立判定）
 *
 * 上报后同时测试「文件加速」与「代理访问型（网页代理）」两种能力：
 *  - 通过任一 → 收录，并加入对应类型的列表
 *  - 两类都通过 → 同时加入两类
 *  - 都未通过 → 不收录
 * 一类不通过不会阻塞另一类的收录，不存在"必须两者都满足"的门槛。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { normalizeHost, prettyName, nodesFromPortal } = require('./crawler');
const { checkMirror } = require('./checks');
const engine = require('./engine');

const { DATA_DIR: DIR } = require('./datadir');
const FILE = path.join(DIR, 'reports.json');

const MAX_KEEP = 200;
const RATE_WINDOW = 60 * 60 * 1000;
const RATE_LIMIT = 60; // 每个来源每小时「成功收录」上限（失败不计）
const ATTEMPT_LIMIT = 180; // 实测尝试上限，仅用于防刷
const GLOBAL_LIMIT = 600; // 全站每小时尝试上限

const LIST_LABEL = {
  download: '文件加速型',
  web: '代理访问型',
  portal: '工具站型',
  both: '文件加速型 + 代理访问型',
};

let reports = null;
const hits = new Map();
let globalHit = { n: 0, reset: 0 };

function load() {
  if (reports) return reports;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    reports = Array.isArray(j) ? j : [];
  } catch {
    reports = [];
  }
  return reports;
}

function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(reports.slice(0, MAX_KEEP)));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.warn('[reports] 写入失败:', e.message);
  }
}

/**
 * 来源标识：IP + UA 摘要。
 * 反向代理后面大量用户共用同一个出口 IP，只用 IP 会把彼此挤掉。
 */
function sourceKey(ip, ua) {
  const h = crypto.createHash('sha256').update(String(ip || '')).digest('hex').slice(0, 10);
  const u = crypto.createHash('sha256').update(String(ua || '')).digest('hex').slice(0, 6);
  return `${h}:${u}`;
}

/**
 * 配额规则：只有「成功收录」才占用每小时额度，测试未通过不计数。
 * 另设一个宽松的尝试上限，仅用于防止被恶意刷接口。
 */
function allow(ip, ua) {
  const now = Date.now();
  if (now > globalHit.reset) globalHit = { n: 0, reset: now + RATE_WINDOW };
  if (globalHit.n >= GLOBAL_LIMIT) {
    return { ok: false, reason: 'attempt', waitMs: Math.max(0, globalHit.reset - now), limit: RATE_LIMIT, remaining: 0 };
  }

  const k = sourceKey(ip, ua);
  const rec = hits.get(k) || { success: 0, attempts: 0, reset: now + RATE_WINDOW };
  if (now > rec.reset) {
    rec.success = 0;
    rec.attempts = 0;
    rec.reset = now + RATE_WINDOW;
  }

  if (rec.success >= RATE_LIMIT) {
    hits.set(k, rec);
    return { ok: false, reason: 'quota', waitMs: Math.max(0, rec.reset - now), limit: RATE_LIMIT, remaining: 0 };
  }
  if (rec.attempts >= ATTEMPT_LIMIT) {
    hits.set(k, rec);
    return { ok: false, reason: 'attempt', waitMs: Math.max(0, rec.reset - now), limit: RATE_LIMIT, remaining: RATE_LIMIT - rec.success };
  }

  rec.attempts += 1;
  globalHit.n += 1;
  hits.set(k, rec);
  if (hits.size > 3000) hits.clear();
  return { ok: true, limit: RATE_LIMIT, remaining: RATE_LIMIT - rec.success, resetAt: rec.reset };
}

/** 提交成功后记账 */
function commitSuccess(ip, ua) {
  const rec = hits.get(sourceKey(ip, ua));
  if (rec) rec.success += 1;
}

/** 查询当前来源的剩余额度（不消耗配额） */
function quota(ip, ua) {
  const now = Date.now();
  const rec = hits.get(sourceKey(ip, ua));
  if (!rec || now > rec.reset) {
    return { limit: RATE_LIMIT, remaining: RATE_LIMIT, resetAt: now + RATE_WINDOW };
  }
  return { limit: RATE_LIMIT, remaining: Math.max(0, RATE_LIMIT - rec.success), resetAt: rec.reset };
}

function record(entry) {
  load();
  reports.unshift(entry);
  if (reports.length > MAX_KEEP) reports.length = MAX_KEEP;
  save();
}

/**
 * 纯判定：测试结果 → 是否收录、加入哪些类型列表。
 * 两类能力独立判定，通过任一即收录，互不阻塞。
 */
function decideApproval(res) {
  if (!res || res.status === 'down') {
    return { approved: false, reason: (res && res.reason) || '不可访问', kinds: [], lists: [] };
  }
  if (res.status === 'slow') {
    return { approved: false, reason: res.reason || '低于收录阈值', kinds: [], lists: [] };
  }
  const kinds = [];
  if (res.kind === 'download' || res.kind === 'both') kinds.push('download');
  if (res.kind === 'web' || res.kind === 'both') kinds.push('web');
  if (res.kind === 'portal') kinds.push('portal');
  return {
    approved: kinds.length > 0,
    reason: '',
    kinds,
    lists: kinds.map((k) => LIST_LABEL[k]),
    kind: res.kind,
  };
}

function metricText(res) {
  const parts = [];
  if (res.kind === 'download' || res.kind === 'both') parts.push(`${Math.round((res.speedBps || 0) / 1024)} KB/s`);
  if (res.kind === 'web') parts.push(`${res.latencyMs} ms`);
  if (!parts.length) parts.push(`${res.latencyMs} ms`); // 工具站只看响应
  return parts.join(' · ');
}

function waitText(waitMs) {
  const sec = Math.max(1, Math.round((waitMs || 0) / 1000));
  if (sec < 90) return `${sec} 秒`;
  return `${Math.ceil(sec / 60)} 分钟`;
}

/**
 * 失败归因：把底层错误码翻译成「具体原因 + 可操作建议」。
 * 只做解释，不改变判定结果。
 */
function explainFailure(res) {
  const d = res.detail || {};
  const code = res.httpCode || 0;
  const rawErr = String(d.rawError || '');
  const pageErr = String(d.pageError || '');

  const has = (re) => re.test(rawErr) || re.test(pageErr);

  if (has(/ENOTFOUND|EAI_AGAIN|DNS/i)) {
    return {
      cause: '域名无法解析',
      hint: '这个域名在当前网络下解析不到，可能是拼写错误、已停用，或被 DNS 污染。',
      steps: ['检查域名是否拼写正确', '用浏览器直接打开该域名首页确认是否存活', '若首页能开但本服务解析失败，可稍后重试'],
    };
  }
  if (has(/ECONNREFUSED/i)) {
    return {
      cause: '连接被拒绝',
      hint: '域名能解析，但对方没有在该端口提供服务，通常说明站点已停止运行。',
      steps: ['浏览器直接访问确认是否已下线', '确认填写的是站点根地址（带 https://，不要带具体文件路径）'],
    };
  }
  if (has(/timeout|ETIMEDOUT|ESOCKETTIMEDOUT/i)) {
    return {
      cause: '连接超时',
      hint: '请求在限定时间内没有响应，站点可能已失效或对当前网络不可达。',
      steps: ['浏览器直接访问，看是否能打开', '若浏览器也打不开，说明该镜像已不可用', '换一个镜像地址再上报'],
    };
  }
  if (has(/CERT|TLS|SSL|EPROTO|self.signed/i)) {
    return {
      cause: 'HTTPS 证书异常',
      hint: '站点证书无效或握手失败，无法安全建立连接。',
      steps: ['浏览器访问时若提示证书风险，说明该站点证书确实有问题', '改用同站点的其他域名或联系站点维护者'],
    };
  }
  if (code === 403) {
    return {
      cause: '站点拒绝访问（403）',
      hint: '对方返回 403，常见于开启了防盗链、需要 Referer，或已封禁服务端 IP。',
      steps: ['浏览器直接访问同一拼接地址，确认是否需要登录或验证', '该站点可能只允许特定来源调用，暂不适合公开收录'],
    };
  }
  if (code === 429) {
    return {
      cause: '触发站点限流（429）',
      hint: '短时间内请求过多被对方限制，不代表站点不可用。',
      steps: ['等待 5–10 分钟后重新提交', '期间不要反复点击提交'],
    };
  }
  if (code === 404) {
    return {
      cause: '路径不被支持（404）',
      hint: '站点能访问，但不认「镜像地址 + 原始链接」这种拼接写法，首页也不是可用的加速工具页。',
      steps: [
        '确认该站点的正确用法（有些用 /https://github.com/...，有些要在页面里粘贴链接）',
        '如果它是个粘贴式工具站，请确认首页能正常打开、且不是空白/跳转页',
        '按站点文档的写法调整后再上报',
      ],
    };
  }
  if (/内容不完整|内容校验不通过/.test(rawErr)) {
    return {
      cause: '返回内容不是 GitHub 文件',
      hint: '能连上，但拿回来的不是目标文件（多为站点首页、错误页或验证页），说明它不支持文件加速用法。',
      steps: [
        '浏览器打开「站点地址/https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore」看返回什么',
        '如果返回的是站点自己的页面，说明它只是网页代理型，不能加速文件',
        '若它确实能代理网页，本次应会被判定为「代理访问型」并收录；两者都不成立则无法收录',
      ],
    };
  }
  if (d.pageOk === false && d.rawOk === false) {
    return {
      cause: '两类能力都不可用',
      hint: '文件加速与网页代理都没通过：既拿不到原始文件，也拿不到 GitHub 页面。',
      steps: [
        '先在浏览器直接打开站点首页，确认站点本身是否存活',
        '确认它至少支持「镜像地址 + 原始链接」或「镜像地址 + github.com 页面」中的一种',
        '若首页正常但两种都不通，该站点可能只服务特定路径，暂不适合收录',
      ],
    };
  }

  return {
    cause: res.reason || '不可访问',
    hint: '未能获取到可用的文件或页面内容。',
    steps: ['浏览器直接访问站点首页确认是否存活', '确认拼接用法正确后重试'],
  };
}

/** 提交上报 */
async function submit({ url, note, ip, ua }) {
  const raw = String(url || '').trim();
  if (!raw) {
    return { ok: false, code: 'empty', message: '请输入镜像地址，例如 https://ghproxy.example.com/' };
  }

  const host = normalizeHost(raw);
  if (!host) {
    return {
      ok: false,
      code: 'invalid',
      message: '域名格式不正确。请填写镜像站点根地址，例如 https://ghproxy.example.com/',
    };
  }

  // 去重放在限流之前：重复提交不该消耗用户的实测配额
  const exist = engine.state.hosts.find((h) => h.host === host);
  if (exist) {
    const existingType =
      exist.kind === 'both' ? '文件加速型 + 代理访问型' : exist.kind === 'web' ? '代理访问型' : '文件加速型';
    return {
      ok: false,
      code: 'exists',
      host,
      status: 'exists',
      kind: exist.kind,
      message:
        exist.status === 'removed'
          ? `该镜像已在库中（「${existingType}」，当前为已剔除状态，每 30 分钟自动复检）`
          : `该镜像已在库中（「${existingType}」），无需重复上报`,
    };
  }

  load();
  if (reports.some((r) => r.host === host && r.status === 'approved')) {
    return { ok: false, code: 'exists', host, message: '该镜像此前已通过审核' };
  }

  // 只有走到这里（真正要发实测）才做尝试计数；失败不占额度
  const q = allow(ip, ua);
  if (!q.ok) {
    if (q.reason === 'quota') {
      return {
        ok: false,
        code: 'rate',
        remaining: 0,
        message: `本小时已成功收录 ${q.limit} 个镜像，达到上限，约 ${waitText(q.waitMs)}后恢复。未通过的提交不计数。`,
      };
    }
    return {
      ok: false,
      code: 'rate',
      remaining: q.remaining,
      message: `操作过于频繁，请 ${waitText(q.waitMs)}后再试。`,
    };
  }

  const at = new Date().toISOString();
  const base = { host, note: String(note || '').slice(0, 120), at, ip: sourceKey(ip, ua) };

  // 两套能力一起测：文件加速 + 网页代理，彼此独立
  let full;
  try {
    full = await checkMirror(host, null, { kind: 'auto' });
  } catch (e) {
    full = { status: 'down', reason: e.message, latencyMs: 0, speedBps: 0, kind: 'download', detail: {} };
  }

  const decision = decideApproval(full);
  const remaining = Math.max(0, q.remaining);

  /* ---------- 都没通过 ---------- */
  if (!decision.approved) {
    const why = explainFailure(full);
    const message =
      full.status === 'slow'
        ? `测试未通过：${why.cause}。${why.hint}`
        : `测试未通过：${why.cause}。${why.hint}`;
    record({
      ...base,
      status: 'rejected',
      reason: why.cause,
      kindTested: full.kind,
      detail: { rawError: (full.detail && full.detail.rawError) || '', httpCode: full.httpCode || 0 },
    });
    return {
      ok: true,
      status: 'rejected',
      host,
      reason: why.cause,
      kind: full.kind,
      hint: why.hint,
      steps: why.steps,
      diagnostics: {
        httpCode: full.httpCode || 0,
        rawError: (full.detail && full.detail.rawError) || '',
        pageError: (full.detail && full.detail.pageError) || '',
        portalError: (full.detail && full.detail.portalError) || '',
      },
      remaining: q.remaining, // 未通过不计数，额度保持不变
      message,
    };
  }

  /* ---------- 通过：按通过的类型收录 ---------- */
  const approved = await engine.addApprovedHost({
    host,
    name: prettyName(host),
    baseUrl: `https://${host}/`,
    kind: full.kind,
    source: 'reported',
  });

  record({
    ...base,
    status: 'approved',
    latencyMs: full.latencyMs,
    speedBps: full.speedBps,
    kindTested: full.kind,
  });
  commitSuccess(ip, ua); // 仅成功收录才占用每小时额度
  const remainingAfter = Math.max(0, q.remaining - 1);

  // 工具站：顺带把它列出的加速节点也测一遍，可用的一并收录
  let nodes = null;
  if (full.kind === 'portal') {
    try {
      const found = await nodesFromPortal(`https://${host}`);
      const added = [];
      for (const n of found) {
        if (engine.state.hosts.some((h) => h.host === n.host)) continue;
        const created = await engine.addApprovedHost({
          host: n.host,
          name: prettyName(n.host),
          baseUrl: `https://${n.host}/`,
          kind: n.kind,
          source: 'reported',
        });
        if (created) added.push(n.host);
      }
      nodes = { found: found.length, added };
    } catch {
      nodes = { found: 0, added: [] };
    }
  }

  const nodeText = nodes && nodes.added.length ? `；并从其节点列表中收录了 ${nodes.added.length} 个可用节点` : '';

  return {
    ok: true,
    status: 'approved',
    host,
    kind: full.kind,
    lists: decision.lists,
    remaining: remainingAfter,
    nodes,
    metrics: { latencyMs: full.latencyMs, speedBps: full.speedBps },
    message: `已收录为「${decision.lists.join('、')}」：${metricText(full)}${nodeText}${
      approved ? '' : '，稍后会在目录中出现'
    }`,
  };
}

function list(limit = 20) {
  load();
  return reports.slice(0, Math.min(limit, 50)).map((r) => ({
    host: r.host,
    status: r.status,
    reason: r.reason || '',
    kind: r.kindTested || 'download',
    at: r.at,
  }));
}

/** 全量导出（含 note、指标、ip 哈希等原始字段），用于备份与站点重建 */
function all() {
  load();
  return reports.slice();
}

function stats() {
  load();
  const total = reports.length;
  const approved = reports.filter((r) => r.status === 'approved').length;
  const rejected = reports.filter((r) => r.status === 'rejected').length;

  // 类型分布：文件加速 / 网页代理 / 两者皆可
  const byKind = { download: 0, web: 0, both: 0 };
  for (const r of reports) {
    const k = r.kindTested || 'download';
    if (k === 'both') byKind.both += 1;
    else if (k === 'web') byKind.web += 1;
    else byKind.download += 1;
  }

  // 近 7 天趋势
  const daily = {};
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    daily[d.toISOString().slice(0, 10)] = { total: 0, approved: 0 };
  }
  for (const r of reports) {
    const key = String(r.at || '').slice(0, 10);
    if (daily[key]) {
      daily[key].total += 1;
      if (r.status === 'approved') daily[key].approved += 1;
    }
  }

  // 去重站点数（同一域名多次上报只算一个）
  const hosts = new Set(reports.map((r) => r.host));

  return {
    total,
    approved,
    rejected,
    pending: Math.max(0, total - approved - rejected),
    passRate: total ? Math.round((approved / total) * 1000) / 10 : 0,
    uniqueHosts: hosts.size,
    byKind,
    daily,
  };
}

module.exports = { submit, list, all, stats, quota, decideApproval, LIST_LABEL, RATE_LIMIT };
