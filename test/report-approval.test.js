'use strict';

/**
 * 上报收录判定的单测：两类能力独立通过、互不阻塞、都通过时同时加入两类。
 */

const test = require('node:test');
const assert = require('node:assert');

const { decideApproval } = require('../lib/reports');

const ok = (kind) => ({ status: 'ok', kind, reason: '', latencyMs: 500, speedBps: 900 * 1024 });

test('只通过文件加速 → 仅加入文件加速型列表', () => {
  const d = decideApproval(ok('download'));
  assert.strictEqual(d.approved, true);
  assert.deepStrictEqual(d.kinds, ['download']);
  assert.deepStrictEqual(d.lists, ['文件加速型']);
});

test('只通过代理访问 → 仅加入代理访问型列表（不被文件加速条件阻塞）', () => {
  const d = decideApproval(ok('web'));
  assert.strictEqual(d.approved, true);
  assert.deepStrictEqual(d.kinds, ['web']);
  assert.deepStrictEqual(d.lists, ['代理访问型']);
});

test('两类都通过 → 同时加入两个列表', () => {
  const d = decideApproval(ok('both'));
  assert.strictEqual(d.approved, true);
  assert.deepStrictEqual(d.kinds, ['download', 'web']);
  assert.deepStrictEqual(d.lists, ['文件加速型', '代理访问型']);
});

test('都未通过 → 不收录', () => {
  const d = decideApproval({ status: 'down', kind: 'download', reason: '不可访问' });
  assert.strictEqual(d.approved, false);
  assert.deepStrictEqual(d.kinds, []);
  assert.strictEqual(d.reason, '不可访问');
});

test('低于阈值 → 不收录，并保留原因', () => {
  const d = decideApproval({ status: 'slow', kind: 'web', reason: '响应异常' });
  assert.strictEqual(d.approved, false);
  assert.strictEqual(d.reason, '响应异常');
});

test('slow 状态即使具备能力也不收录（避免低速站点污染目录）', () => {
  const d = decideApproval({ status: 'slow', kind: 'both', reason: '速度低于阈值' });
  assert.strictEqual(d.approved, false);
  assert.deepStrictEqual(d.kinds, []);
});

test('空结果不崩且判定为不收录', () => {
  const d = decideApproval(null);
  assert.strictEqual(d.approved, false);
  assert.deepStrictEqual(d.kinds, []);
});
