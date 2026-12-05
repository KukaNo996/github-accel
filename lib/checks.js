'use strict';

/**
 * 单镜像的三项实测：raw 文件内容校验、release 附件吞吐、仓库页面代理能力。
 * 判定一律基于「实测内容」，不看状态码，避免把返回错误 JSON 的站点判为可用。
 */

const { request } = require('./net');
const config = require('./config');

const { fixtures, thresholds } = config;

async function probeRaw(baseUrl, f) {
  const r = await request(baseUrl.replace(/\/+$/, '') + '/' + f.url, {
    maxBytes: 64 * 1024,
    timeoutMs: 12000,
    keepBody: 8192,
  });

  const contentOk =
    !r.error && r.bytes >= f.minBytes && r.bytes <= f.maxBytes && r.body.includes(f.marker);

  return {
    ok: Boolean(contentOk),
    code: r.code || 0,
    latencyMs: r.ttfbMs || 0,
    bytes: r.bytes || 0,
    via: f.label,
    error: r.error || (contentOk ? '' : r.bytes < f.minBytes ? '内容不完整' : '内容校验不通过'),
  };
}

/**
 * 内容校验：优先 raw.githubusercontent.com，失败再试 github.com/.../raw/...
 * 两类地址指向同一份文件，校验特征一致，因此标准不受影响。
 * 只放行 github.com 的镜像相当常见，不试第二种会把可用站点误判为失效。
 */
async function checkRaw(baseUrl) {
  const first = await probeRaw(baseUrl, fixtures.raw);
  if (first.ok) return first;

  const alt = await probeRaw(baseUrl, fixtures.rawAlt);
  if (alt.ok) return { ...alt, ok: true, error: '' };

  // 都失败：优先报告主路径的原因，更能反映真实故障
  return first;
}

async function checkSpeed(baseUrl) {
  const f = fixtures.speed;
  const r = await request(baseUrl.replace(/\/+$/, '') + '/' + f.url, {
    maxBytes: f.sampleBytes,
    timeoutMs: f.timeoutMs,
    keepBody: 512,
  });

  const delivered = (r.bytes || 0) >= f.minBytes;
  const ok = delivered && !r.error && r.code >= 200 && r.code < 400;

  return {
    ok,
    code: r.code || 0,
    speedBps: r.bps || 0,
    bytes: r.bytes || 0,
    error: r.error && !delivered ? r.error : ok ? '' : '下载速率过低',
  };
}

async function checkPage(baseUrl) {
  const f = fixtures.page;
  const r = await request(baseUrl.replace(/\/+$/, '') + '/' + f.url, {
    maxBytes: 240 * 1024,
    timeoutMs: 13000,
    keepBody: 200 * 1024,
  });

  const html = /html/i.test(r.ctype || '');
  const ok =
    !r.error && html && (r.bytes || 0) >= f.minBytes && r.body.includes(f.marker);

  return {
    ok: Boolean(ok),
    code: r.code || 0,
    bytes: r.bytes || 0,
    error: r.error || (ok ? '' : html ? '页面内容异常' : '不支持页面代理'),
  };
}

/**
 * 工具站检测：站点本身就是个「粘贴链接→生成加速地址」的网页工具，
 * 不支持前缀拼接，但用户可以直接打开它使用。
 */
async function checkPortal(baseUrl) {
  const r = await request(baseUrl.replace(/\/+$/, '') + '/', {
    maxBytes: 200 * 1024,
    timeoutMs: 12000,
    keepBody: 120 * 1024,
  });

  const html = /html/i.test(r.ctype || '');
  const body = r.body || '';
  const looksTool =
    html &&
    (r.bytes || 0) >= 2048 &&
    /github|加速|proxy|镜像|mirror/i.test(body) &&
    !/parked|domain is for sale|待售/i.test(body);

  return {
    ok: Boolean(!r.error && r.code >= 200 && r.code < 400 && looksTool),
    code: r.code || 0,
    bytes: r.bytes || 0,
    error: r.error || (looksTool ? '' : '站点首页不是可用的加速工具页'),
  };
}

/**
 * 纯判定逻辑：根据实测结果得出状态与能力，便于单测覆盖。
 * @param {{rawOk:boolean, latencyMs:number, speedBps:number, speedOk:boolean, pageOk:boolean, forcedKind?:string}} m
 */
function classify(m) {
  const forced = m.forcedKind || 'auto';
  const fileCapable = Boolean(m.rawOk) && m.speedOk !== false;
  const webCapable = Boolean(m.pageOk);
  const portalCapable = Boolean(m.portalOk);

  const allowFile = forced === 'auto' || forced === 'download';
  const allowWeb = forced === 'auto' || forced === 'web';

  const filePass = allowFile && Boolean(m.rawOk) && m.speedOk;
  const webPass = allowWeb && webCapable;
  const portalPass = allowWeb && portalCapable;

  // 能力标记：即使本轮不参与判定，也如实记录
  const caps = {
    file: Boolean(m.rawOk) && m.speedOk !== false,
    web: webCapable,
    portal: portalCapable,
  };

  if (!filePass && !webPass) {
    // 纯工具站：首页可用、能粘贴链接使用，虽不支持前缀拼接也算可用
    if (portalPass) {
      return {
        status: m.latencyMs > thresholds.maxLatencyMs ? 'slow' : 'ok',
        reason: m.latencyMs > thresholds.maxLatencyMs ? '响应异常' : '',
        kind: 'portal',
        caps,
        fileCapable,
        webCapable,
      };
    }
    return {
      status: 'down',
      reason: !allowFile && !allowWeb ? '类型未知' : m.rawOk ? '速度或内容不达标' : webCapable ? '类型不匹配' : '不可访问',
      kind: 'download',
      caps,
      fileCapable,
      webCapable,
    };
  }

  const kind = filePass && webPass ? 'both' : filePass ? 'download' : 'web';

  if (filePass) {
    if (m.latencyMs > thresholds.maxLatencyMs) {
      return { status: 'slow', reason: '响应异常', kind, caps, fileCapable, webCapable };
    }
    if (m.speedBps < thresholds.minSpeedBps) {
      return { status: 'slow', reason: '速度低于阈值', kind, caps, fileCapable, webCapable };
    }
    const status = m.speedBps >= thresholds.fastSpeedBps ? 'fast' : 'ok';
    return { status, reason: '', kind, caps, fileCapable, webCapable };
  }

  // 仅网页代理：没有下载速度指标，只看是否可用
  if (m.latencyMs > thresholds.maxLatencyMs) {
    return { status: 'slow', reason: '响应异常', kind, caps, fileCapable, webCapable };
  }
  return { status: 'ok', reason: '', kind, caps, fileCapable, webCapable };
}

/**
 * 深度检测：先验文件能力，不通过再看网页代理能力。
 * kind 可指定 'download' | 'web' | 'auto'（默认）。
 */
async function checkMirror(host, baseUrl, opts = {}) {
  const base = baseUrl || `https://${host}/`;
  const forcedKind = opts.kind || 'auto';

  const raw = await checkRaw(base);

  let speed = { ok: false, code: 0, speedBps: 0, bytes: 0, error: '' };
  let page = { ok: false, code: 0, bytes: 0, error: '' };
  let portal = { ok: false, code: 0, bytes: 0, error: '' };

  if (raw.ok) {
    const [s, p] = await Promise.all([checkSpeed(base), checkPage(base)]);
    speed = s;
    page = p;
  } else if (forcedKind !== 'download') {
    // 文件取不到时，再确认它是否只是不支持文件加速的网页代理
    page = await checkPage(base);
    if (!page.ok) portal = await checkPortal(base);
  }

  const c = classify({
    rawOk: raw.ok,
    latencyMs: raw.latencyMs || 0,
    speedBps: speed.speedBps || 0,
    speedOk: Boolean(speed.ok),
    pageOk: Boolean(page.ok),
    portalOk: Boolean(portal.ok),
    forcedKind,
  });

  return {
    status: c.status,
    reason: c.reason,
    kind: c.kind,
    fileOk: c.caps.file,
    webOk: raw.ok || forcedKind !== 'download' ? Boolean(page.ok) : null,
    portalOk: Boolean(portal.ok),
    httpCode: raw.code || speed.code || page.code || portal.code || 0,
    latencyMs: raw.latencyMs || page.ttfbMs || 0,
    speedBps: speed.speedBps || 0,
    detail: {
      rawOk: raw.ok,
      speedOk: speed.ok,
      pageOk: page.ok,
      portalOk: portal.ok,
      rawError: raw.error || '',
      speedError: speed.error || '',
      pageError: page.error || '',
      portalError: portal.error || '',
      sampleBytes: speed.bytes || 0,
    },
  };
}

/** 轻量检测：只验能力，用于候选与复检 */
async function quickCheck(host, baseUrl, opts = {}) {
  const base = baseUrl || `https://${host}/`;
  const raw = await checkRaw(base);
  if (raw.ok) {
    return {
      ok: true,
      status: 'ok',
      kind: 'download',
      httpCode: raw.code || 0,
      latencyMs: raw.latencyMs || 0,
      reason: '',
    };
  }

  if (opts.kind === 'download') {
    return { ok: false, status: 'down', httpCode: raw.code || 0, latencyMs: raw.latencyMs || 0, reason: raw.error || '' };
  }

  const page = await checkPage(base);
  if (page.ok) {
    return {
      ok: true,
      status: 'ok',
      kind: 'web',
      httpCode: page.code || 0,
      latencyMs: raw.latencyMs || 0,
      reason: '',
    };
  }

  return { ok: false, status: 'down', httpCode: raw.code || 0, latencyMs: raw.latencyMs || 0, reason: raw.error || '不可访问' };
}

module.exports = { checkMirror, quickCheck, checkRaw, checkSpeed, checkPage, checkPortal, classify };
