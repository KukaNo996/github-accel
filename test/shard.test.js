'use strict';

/**
 * 分片调度：按百分比切批、跳过近期已测节点、游标回绕覆盖全量。
 */

const test = require('node:test');
const assert = require('node:assert');

const { planShard } = require('../lib/engine');

function hosts(n, status = 'ok') {
  return Array.from({ length: n }, (_, i) => ({ host: `h${i}.example.com`, status }));
}

test('批次大小按百分比向上取整', () => {
  const plan = planShard({ hosts: hosts(20), percent: 20, minGapMs: 0, now: 1000 });
  assert.equal(plan.total, 20);
  assert.equal(plan.batchSize, 4);
  assert.equal(plan.batch.length, 4);
});

test('百分比过小时至少取 1 个', () => {
  const plan = planShard({ hosts: hosts(10), percent: 5, minGapMs: 0, now: 1000 });
  assert.equal(plan.batchSize, 1);
  assert.equal(plan.batch.length, 1);
});

test('连续推进可覆盖所有节点且不重复', () => {
  const list = hosts(20);
  const now = 1000;
  const seen = new Set();
  let cursor = 0;
  let cycles = 0;

  for (let i = 0; i < 5; i += 1) {
    const plan = planShard({ hosts: list, cursor, percent: 20, minGapMs: 0, now });
    for (const h of plan.batch) {
      assert.ok(!seen.has(h.host), `节点 ${h.host} 被重复测试`);
      seen.add(h.host);
    }
    if (plan.wrapped) cycles += 1;
    cursor = plan.cursor;
  }

  assert.equal(seen.size, 20, '五批应覆盖全部 20 个节点');
  assert.ok(cycles >= 1, '推进一圈应标记回绕');
});

test('跳过最小间隔内已测过的节点', () => {
  const list = hosts(10);
  const now = 60 * 60 * 1000;
  // 前 5 个刚测过
  list.slice(0, 5).forEach((h) => (h.lastProbeAt = new Date(now - 60 * 1000).toISOString()));

  const plan = planShard({ hosts: list, cursor: 0, percent: 50, minGapMs: 30 * 60 * 1000, now });
  assert.equal(plan.batch.length, 5);
  assert.ok(
    plan.batch.every((h) => Number(h.host.slice(1).split('.')[0]) >= 5),
    '应跳过近期已测的 5 个节点'
  );
});

test('全部节点都在冷却期时返回空批次', () => {
  const list = hosts(8);
  const now = 60 * 60 * 1000;
  list.forEach((h) => (h.lastProbeAt = new Date(now - 1000).toISOString()));

  const plan = planShard({ hosts: list, cursor: 0, percent: 50, minGapMs: 30 * 60 * 1000, now });
  assert.equal(plan.batch.length, 0);
});

test('剔除状态的节点不参与分片', () => {
  const list = [...hosts(5), ...hosts(3, 'removed')];
  const plan = planShard({ hosts: list, percent: 100, minGapMs: 0, now: 1000 });
  assert.equal(plan.total, 5);
  assert.equal(plan.batch.length, 5);
});

test('游标非法值被归一化', () => {
  const plan = planShard({ hosts: hosts(6), cursor: -3, percent: 50, minGapMs: 0, now: 1000 });
  assert.equal(plan.batch.length, 3);
  assert.ok(plan.cursor >= 0 && plan.cursor < 6);
});
