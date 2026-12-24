'use strict';

/**
 * 已剔除镜像分级复检：
 * - 成功率高（okChecks/checks 达阈值且样本足够）的节点每 15 分钟到期；
 * - 其余节点保持 30 分钟到期；
 * - 批量上限下高优先级节点优先入选；
 * - 复检通过恢复可用并清除 removed 字段，失败保持 removed 并更新原因/时间。
 */

const test = require('node:test');
const assert = require('node:assert');

const engine = require('../lib/engine');
const config = require('../lib/config');

const T = config.thresholds;
const MIN = 60 * 1000;
const BASE = Date.parse('2026-06-01T12:00:00.000Z');

const FULL_FAST = {
  status: 'fast',
  reason: '',
  kind: 'download',
  fileOk: true,
  webOk: true,
  httpCode: 200,
  latencyMs: 120,
  speedBps: 2 * 1024 * 1024,
  detail: { rawOk: true, speedOk: true, pageOk: true },
};

function makeRemoved(host, extra = {}) {
  return {
    host,
    name: host,
    baseUrl: `https://${host}/`,
    kind: 'download',
    source: 'seed',
    status: 'removed',
    httpCode: 502,
    latencyMs: 0,
    speedBps: 0,
    checks: 20,
    okChecks: 18,
    failStreak: 3,
    slowStreak: 0,
    webOk: false,
    lastCheckedAt: '2026-05-31T00:00:00.000Z',
    lastOkAt: null,
    removedAt: new Date(BASE - T.quarantineRetryMs).toISOString(),
    removedReason: '连续 3 次不可访问',
    lastQuarantineAt: null,
    lastManualRetestAt: null,
    detail: null,
    ...extra,
  };
}

function resetState(hosts = []) {
  engine.state.hosts = hosts;
  engine.state.events = [];
  engine.state.logs = [];
  engine.state.updatedAt = null;
}

const DOWN = async () => ({ status: 'down', reason: '仍然不可访问', httpCode: 502, latencyMs: 0, speedBps: 0 });

test('配置提供 15/30 分钟分级、成功率阈值、最小样本数与不超过 15 分钟的扫描 tick', () => {
  assert.equal(T.quarantineHighRateRetryMs, 15 * MIN);
  assert.equal(T.quarantineRetryMs, 30 * MIN);
  assert.equal(T.quarantineHighRateThreshold, 0.8);
  assert.equal(T.quarantineHighRateMinChecks, 5);
  assert.ok(T.quarantineSweepMs <= T.quarantineHighRateRetryMs, '扫描 tick 不能慢于 15 分钟');
  assert.ok(T.quarantineMaxBatch >= 1);
});

test('高成功率判定要求达到阈值且不小于最小样本数', () => {
  assert.equal(engine.isHighSuccessHost({ checks: 5, okChecks: 4 }), true, '80% 且样本 5 次为高成功率');
  assert.equal(engine.isHighSuccessHost({ checks: 20, okChecks: 16 }), true);
  assert.equal(engine.isHighSuccessHost({ checks: 5, okChecks: 3 }), false, '60% 未达阈值');
  assert.equal(engine.isHighSuccessHost({ checks: 4, okChecks: 4 }), false, '样本不足 5 次不判为高成功率');
  assert.equal(engine.isHighSuccessHost({ checks: 0, okChecks: 0 }), false);
});

test('高成功率节点 15 分钟到期并复检，低成功率/小样本节点不提前到期；低成功率 30 分钟才到期', async () => {
  const high = makeRemoved('high-rate.example.com', {
    checks: 20,
    okChecks: 18,
    removedAt: new Date(BASE - 15 * MIN).toISOString(),
  });
  const low = makeRemoved('low-rate.example.com', {
    checks: 20,
    okChecks: 5,
    removedAt: new Date(BASE - 29 * MIN).toISOString(),
  });
  const smallSample = makeRemoved('small-sample.example.com', {
    checks: 3,
    okChecks: 3,
    removedAt: new Date(BASE - 20 * MIN).toISOString(),
  });
  resetState([low, smallSample, high]);

  const seen = [];
  const r1 = await engine.runQuarantineSweep({
    now: BASE,
    gapMs: 0,
    check: async (host) => {
      seen.push(host);
      return DOWN();
    },
    save: () => {},
  });

  assert.deepEqual(seen, ['high-rate.example.com'], '仅高成功率到期节点应被复检');
  assert.equal(r1.checked, 1);
  assert.equal(r1.restored, 0);
  assert.equal(high.status, 'removed');
  assert.equal(high.removedReason, '复检未通过：仍然不可访问');
  assert.equal(high.lastQuarantineAt, new Date(BASE).toISOString());
  assert.equal(high.checks, 21, '失败复检只计一次检测');
  assert.equal(low.checks, 20, '未到期节点不应被检测');
  assert.equal(low.lastQuarantineAt, null);
  assert.equal(smallSample.lastQuarantineAt, null);

  // 再过 1 分钟：low 自 removedAt 起满 30 分钟到期；high 刚复检 1 分钟不到 15 分钟，不再重复
  seen.length = 0;
  const r2 = await engine.runQuarantineSweep({
    now: BASE + MIN,
    gapMs: 0,
    check: async (host) => {
      seen.push(host);
      return DOWN();
    },
    save: () => {},
  });
  assert.deepEqual(seen, ['low-rate.example.com']);
  assert.equal(r2.checked, 1);
  assert.equal(low.removedReason, '复检未通过：仍然不可访问');
  assert.equal(low.lastQuarantineAt, new Date(BASE + MIN).toISOString());
  assert.equal(smallSample.lastQuarantineAt, null, '小样本节点仍按 30 分钟间隔，尚未到期');
});

test('批量上限下优先安排高成功率节点，且同优先级按上次复检更早者优先', () => {
  const lows = Array.from({ length: 12 }, (_, i) =>
    makeRemoved(`low-${i}.example.com`, {
      checks: 20,
      okChecks: 4,
      removedAt: new Date(BASE - 120 * MIN).toISOString(),
      lastQuarantineAt: new Date(BASE - (90 + i) * MIN).toISOString(),
    })
  );
  const highs = [
    makeRemoved('high-new.example.com', {
      checks: 20,
      okChecks: 18,
      lastQuarantineAt: new Date(BASE - 20 * MIN).toISOString(),
    }),
    makeRemoved('high-old.example.com', {
      checks: 20,
      okChecks: 18,
      lastQuarantineAt: new Date(BASE - 40 * MIN).toISOString(),
    }),
    makeRemoved('high-mid.example.com', {
      checks: 20,
      okChecks: 18,
      lastQuarantineAt: new Date(BASE - 25 * MIN).toISOString(),
    }),
  ];
  // 低优先级节点排在数组前面且更早到期，验证不会被其挤占
  const hosts = [...lows, ...highs];
  const due = engine.planQuarantineDue(hosts, BASE, { maxBatch: 12 });

  assert.equal(due.length, 12);
  assert.deepEqual(
    due.slice(0, 3).map((h) => h.host),
    ['high-old.example.com', 'high-mid.example.com', 'high-new.example.com'],
    '高成功率节点全部优先入选并按复检时间从早到晚排序'
  );
  assert.ok(
    due.slice(3).every((h) => h.host.startsWith('low-')),
    '剩余名额才分配给已到期的低优先级节点'
  );

  // 正在进行检测的节点应从计划中跳过
  const blocked = new Set(['high-old.example.com']);
  const dueBlocked = engine.planQuarantineDue(hosts, BASE, { maxBatch: 12, checkingHosts: blocked });
  assert.equal(dueBlocked.some((h) => h.host === 'high-old.example.com'), false);
  assert.equal(dueBlocked.length, 12);
});

test('批量上限实际生效：高成功率节点优先被复检，低优先级只补足剩余名额', async () => {
  const lows = Array.from({ length: 15 }, (_, i) =>
    makeRemoved(`low-${i}.example.com`, {
      checks: 20,
      okChecks: 2,
      lastQuarantineAt: new Date(BASE - 60 * MIN).toISOString(),
    })
  );
  const highs = Array.from({ length: 3 }, (_, i) =>
    makeRemoved(`high-${i}.example.com`, {
      checks: 20,
      okChecks: 18,
      lastQuarantineAt: new Date(BASE - 20 * MIN).toISOString(),
    })
  );
  resetState([...lows, ...highs]);

  const seen = [];
  const r = await engine.runQuarantineSweep({
    now: BASE,
    maxBatch: 12,
    gapMs: 0,
    check: async (host) => {
      seen.push(host);
      return DOWN();
    },
    save: () => {},
  });

  assert.equal(r.checked, 12);
  assert.equal(seen.length, 12);
  for (const h of highs) assert.ok(seen.includes(h.host), `高成功率节点 ${h.host} 应优先被复检`);
  assert.equal(seen.filter((x) => x.startsWith('low-')).length, 9);
  assert.ok(lows.some((h) => !seen.includes(h.host)), '超量低优先级节点应留待下一轮，避免挤占高优先级');
});

test('复检通过：恢复为可用、清零 removed 字段并记录 recover 事件', async () => {
  const host = 'recovered.example.com';
  resetState([
    makeRemoved(host, {
      checks: 10,
      okChecks: 9,
      lastQuarantineAt: new Date(BASE - 15 * MIN).toISOString(),
      removedAt: '2026-05-31T01:00:00.000Z',
      removedReason: '连续 3 次不可访问',
    }),
  ]);

  let saves = 0;
  const r = await engine.runQuarantineSweep({
    now: BASE,
    gapMs: 0,
    check: async (h) => {
      assert.equal(h, host);
      return FULL_FAST;
    },
    save: () => {
      saves += 1;
    },
  });

  const h = engine.state.hosts[0];
  assert.equal(r.checked, 1);
  assert.equal(r.restored, 1);
  assert.equal(h.status, 'fast');
  assert.equal(h.removedAt, null);
  assert.equal(h.removedReason, '');
  assert.equal(h.failStreak, 0);
  assert.equal(h.slowStreak, 0);
  assert.equal(h.checks, 11, '复检成功只按一次检测计数');
  assert.equal(h.okChecks, 10);
  assert.equal(h.lastQuarantineAt, new Date(BASE).toISOString());
  assert.ok(h.lastCheckedAt);
  assert.ok(
    engine.state.events.some(
      (e) => e.type === 'recover' && e.host === host && e.msg === '复检通过（2048 KB/s · 120 ms），已重新收录'
    ),
    '保留原有 recover 事件与文案'
  );
  assert.ok(engine.state.events.some((e) => e.type === 'quarantine'));
  assert.ok(saves >= 1);
});

test('检测异常：保持 removed，更新原因与复检时间', async () => {
  const host = 'error.example.com';
  resetState([
    makeRemoved(host, {
      checks: 20,
      okChecks: 18,
      lastQuarantineAt: new Date(BASE - 20 * MIN).toISOString(),
    }),
  ]);

  const r = await engine.runQuarantineSweep({
    now: BASE,
    gapMs: 0,
    check: async () => {
      throw new Error('socket timeout');
    },
    save: () => {},
  });

  const h = engine.state.hosts[0];
  assert.equal(r.checked, 1);
  assert.equal(r.restored, 0);
  assert.equal(h.status, 'removed');
  assert.equal(h.removedReason, '复检未通过：socket timeout');
  assert.equal(h.lastQuarantineAt, new Date(BASE).toISOString());
  assert.equal(h.checks, 21);
  assert.equal(engine.state.events.some((e) => e.type === 'recover'), false);
});

test('兜底：无到期节点时返回 checked=0 且不触发检测', async () => {
  resetState([
    makeRemoved('fresh-high.example.com', {
      checks: 20,
      okChecks: 20,
      lastQuarantineAt: new Date(BASE - 5 * MIN).toISOString(),
    }),
  ]);
  let calls = 0;
  const r = await engine.runQuarantineSweep({
    now: BASE,
    check: async () => {
      calls += 1;
      return FULL_FAST;
    },
    save: () => {},
  });
  assert.deepEqual(r, { checked: 0, restored: 0 });
  assert.equal(calls, 0);
});
