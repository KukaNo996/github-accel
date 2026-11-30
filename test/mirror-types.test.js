'use strict';

/**
 * 两类镜像站的判定逻辑单测（不发起网络请求，只测纯函数 classify）。
 * 依据 docs/MIRROR-TYPES.md：文件加速型与代理访问型各自独立判定，互不充当回归证据。
 */

const test = require('node:test');
const assert = require('node:assert');

const { classify } = require('../lib/checks');
const config = require('../lib/config');

const MIN = config.thresholds.minSpeedBps;
const FAST = config.thresholds.fastSpeedBps;
const MAX_LAT = config.thresholds.maxLatencyMs;

const fileMetrics = (over = {}) => ({
  rawOk: true,
  speedOk: true,
  speedBps: 2 * 1024 * 1024,
  latencyMs: 300,
  pageOk: false,
  forcedKind: 'auto',
  ...over,
});

const webMetrics = (over = {}) => ({
  rawOk: false,
  speedOk: false,
  speedBps: 0,
  latencyMs: 500,
  pageOk: true,
  forcedKind: 'auto',
  ...over,
});

/* ==================== 文件加速型 ==================== */

test('文件加速型：内容与速度达标 → fast', () => {
  const r = classify(fileMetrics({ speedBps: FAST + 1 }));
  assert.strictEqual(r.status, 'fast');
  assert.strictEqual(r.kind, 'download');
  assert.strictEqual(r.caps.file, true);
  assert.strictEqual(r.caps.web, false);
});

test('文件加速型：速度高于下限但未到极速 → ok', () => {
  const r = classify(fileMetrics({ speedBps: MIN + 1 }));
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.kind, 'download');
});

test('文件加速型：速度低于阈值 → slow（不得判为可用）', () => {
  const r = classify(fileMetrics({ speedBps: MIN - 1 }));
  assert.strictEqual(r.status, 'slow');
  assert.strictEqual(r.reason, '速度低于阈值');
});

test('文件加速型：首字节超时 → slow（响应异常）', () => {
  const r = classify(fileMetrics({ latencyMs: MAX_LAT + 1 }));
  assert.strictEqual(r.status, 'slow');
  assert.strictEqual(r.reason, '响应异常');
});

test('文件加速型：内容取不到 → down', () => {
  const r = classify(fileMetrics({ rawOk: false, speedBps: 0, pageOk: false }));
  assert.strictEqual(r.status, 'down');
  assert.strictEqual(r.caps.file, false);
});

/* ==================== 代理访问型 ==================== */

test('代理访问型：页面可获取（即使文件不可用）→ ok，且不被下载速度判负', () => {
  const r = classify(webMetrics());
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.kind, 'web');
  assert.strictEqual(r.caps.web, true);
  assert.strictEqual(r.caps.file, false);
  // 关键回归：速度阈值为 0 也不能把代理型判成 slow
  assert.notStrictEqual(r.status, 'slow');
});

test('代理访问型：首字节超时 → slow（响应异常），而非 down', () => {
  const r = classify(webMetrics({ latencyMs: MAX_LAT + 1 }));
  assert.strictEqual(r.status, 'slow');
  assert.strictEqual(r.reason, '响应异常');
});

test('代理访问型：页面也拿不到 → down', () => {
  const r = classify(webMetrics({ pageOk: false }));
  assert.strictEqual(r.status, 'down');
});

/* ==================== 类型强制与互斥 ==================== */

test('指定「文件加速」时，纯代理型站点判失败（类型不匹配）', () => {
  const r = classify(webMetrics({ forcedKind: 'download' }));
  assert.strictEqual(r.status, 'down');
  assert.strictEqual(r.caps.web, true, '仍应如实记录它具备网页能力');
});

test('指定「网页代理」时，纯文件加速型站点判失败', () => {
  const r = classify(fileMetrics({ forcedKind: 'web' }));
  assert.strictEqual(r.status, 'down');
  assert.strictEqual(r.caps.file, true, '仍应如实记录它具备文件能力');
});

/* ==================== 兼具两类 ==================== */

test('两类能力都具备 → kind=both', () => {
  const r = classify(fileMetrics({ pageOk: true }));
  assert.strictEqual(r.kind, 'both');
  assert.ok(['fast', 'ok'].includes(r.status));
});

/* ==================== 兼容性回归 ==================== */

test('回归：不传 forcedKind 时等价于 auto，既有文件加速行为不变', () => {
  const a = classify(fileMetrics({ speedBps: 1.5 * 1024 * 1024, forcedKind: undefined }));
  assert.strictEqual(a.status, 'fast');
  assert.strictEqual(a.kind, 'download');

  const b = classify({ rawOk: true, speedOk: true, speedBps: 400 * 1024, latencyMs: 800, pageOk: false });
  assert.strictEqual(b.status, 'ok');
  assert.strictEqual(b.kind, 'download');
});

/* ==================== 工具站型（粘贴式站点） ==================== */

const portalMetrics = (over = {}) => ({
  rawOk: false,
  speedOk: false,
  speedBps: 0,
  latencyMs: 400,
  pageOk: false,
  portalOk: true,
  forcedKind: 'auto',
  ...over,
});

test('工具站型：不支持前缀拼接但首页可用 → 收录为 portal，而非判失败', () => {
  const r = classify(portalMetrics());
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.kind, 'portal');
  assert.strictEqual(r.caps.portal, true);
});

test('工具站型：首页响应超时 → slow，而非直接丢弃', () => {
  const r = classify(portalMetrics({ latencyMs: MAX_LAT + 1 }));
  assert.strictEqual(r.status, 'slow');
  assert.strictEqual(r.reason, '响应异常');
});

test('工具站型：指定「文件加速」时不按工具站收录（避免误解用途）', () => {
  const r = classify(portalMetrics({ forcedKind: 'download' }));
  assert.strictEqual(r.status, 'down');
});

test('文件加速与网页代理都通过时，优先归类为 both，不受工具站影响', () => {
  const r = classify(fileMetrics({ pageOk: true, portalOk: true }));
  assert.strictEqual(r.kind, 'both');
});
