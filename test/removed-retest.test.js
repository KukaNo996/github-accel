'use strict';

/**
 * 已剔除镜像手动重新测试：
 * - 完整检测通过 → 恢复可用并记录 recover 事件；
 * - 不通过 / 检测异常 → 保持 removed 并更新原因；
 * - 每镜像每小时仅允许触发一次，冷却持久化在节点上（重启后仍拒绝）；
 * - 同一镜像并发触发被拒绝。
 */

const test = require('node:test');
const assert = require('node:assert');

const engine = require('../lib/engine');
const config = require('../lib/config');

const HOST = 'retest-mirror.example.com';
const BASE = Date.parse('2026-06-01T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;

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

function makeRemoved(extra = {}) {
  return {
    host: HOST,
    name: HOST,
    baseUrl: `https://${HOST}/`,
    kind: 'download',
    source: 'seed',
    status: 'removed',
    httpCode: 502,
    latencyMs: 0,
    speedBps: 0,
    checks: 2,
    okChecks: 0,
    failStreak: 3,
    slowStreak: 0,
    webOk: false,
    lastCheckedAt: '2026-05-31T00:00:00.000Z',
    lastOkAt: null,
    removedAt: '2026-05-31T01:00:00.000Z',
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
}

test('完整检测通过：恢复为可用、记录 recover 事件并持久化冷却', async () => {
  resetState([makeRemoved()]);
  let saves = 0;
  let savedHost = null;
  const r = await engine.retestRemovedHost(HOST, {
    now: BASE,
    check: async () => FULL_FAST,
    save: () => {
      saves += 1;
      savedHost = engine.state.hosts[0];
    },
  });

  const h = engine.state.hosts[0];
  assert.equal(r.ok, true);
  assert.equal(r.restored, true);
  assert.equal(r.status, 'fast');
  assert.equal(r.speedBps, FULL_FAST.speedBps);
  assert.equal(h.status, 'fast');
  assert.equal(h.removedAt, null);
  assert.equal(h.removedReason, '');
  assert.equal(h.failStreak, 0);
  assert.equal(h.slowStreak, 0);
  assert.equal(h.okChecks, 1);
  assert.equal(h.checks, 3, '只应按一次检测计数');
  assert.equal(h.lastManualRetestAt, new Date(BASE).toISOString());
  assert.ok(h.lastQuarantineAt, '应更新 lastQuarantineAt，避免立即被自动复检重复测试');
  assert.ok(engine.state.events.some((e) => e.type === 'recover' && e.host === HOST));
  assert.ok(saves >= 2, '触发时与完成后都应保存');
  assert.equal(savedHost.lastManualRetestAt, new Date(BASE).toISOString());
});

test('检测不通过（slow）：保持 removed 并更新原因', async () => {
  resetState([makeRemoved()]);
  let saves = 0;
  const r = await engine.retestRemovedHost(HOST, {
    now: BASE,
    check: async () => ({ status: 'slow', reason: '速度低于阈值', httpCode: 200, latencyMs: 500, speedBps: 100 * 1024 }),
    save: () => {
      saves += 1;
    },
  });

  const h = engine.state.hosts[0];
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.match(r.error, /重新测试未通过：速度低于阈值/);
  assert.equal(h.status, 'removed');
  assert.equal(h.removedAt, '2026-05-31T01:00:00.000Z');
  assert.match(h.removedReason, /重新测试未通过：速度低于阈值/);
  assert.equal(h.checks, 3);
  assert.equal(h.lastManualRetestAt, new Date(BASE).toISOString());
  assert.ok(saves >= 2);
  assert.ok(!engine.state.events.some((e) => e.type === 'recover'));
});

test('检测抛异常：按未通过处理，保持服务与节点状态稳定', async () => {
  resetState([makeRemoved()]);
  const r = await engine.retestRemovedHost(HOST, {
    now: BASE,
    check: async () => {
      throw new Error('socket timeout');
    },
    save: () => {},
  });

  const h = engine.state.hosts[0];
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.match(h.removedReason, /重新测试未通过：socket timeout/);
  assert.equal(h.status, 'removed');
  // 异常后互斥标记应被释放，可继续正常触发
  assert.equal(engine.state.events.some((e) => e.type === 'recover'), false);
});

test('1 小时内重复触发被拒绝，即使模拟进程重启后仍拒绝', async () => {
  resetState([makeRemoved()]);
  let calls = 0;
  const fail = async () => {
    calls += 1;
    return { status: 'down', reason: '不可访问', httpCode: 502, latencyMs: 0, speedBps: 0 };
  };

  const first = await engine.retestRemovedHost(HOST, { now: BASE, check: fail, save: () => {} });
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'failed');
  assert.equal(calls, 1);

  // 30 分钟后重复触发：服务端冷却拒绝，且不再执行检测
  const second = await engine.retestRemovedHost(HOST, {
    now: BASE + 30 * 60 * 1000,
    check: fail,
    save: () => {},
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'cooldown');
  assert.equal(second.waitMs, 30 * 60 * 1000);
  assert.equal(second.nextAt, new Date(BASE + HOUR).toISOString());
  assert.equal(calls, 1, '冷却期内不应再执行检测');

  // 模拟进程重启：从持久化 JSON 恢复节点并重新归一化
  const persisted = JSON.parse(JSON.stringify(engine.state.hosts));
  resetState(persisted.map((h) => engine.normalizeHostRecord(h)));
  const afterRestart = await engine.retestRemovedHost(HOST, {
    now: BASE + 45 * 60 * 1000,
    check: fail,
    save: () => {},
  });
  assert.equal(afterRestart.ok, false);
  assert.equal(afterRestart.reason, 'cooldown');
  assert.equal(afterRestart.waitMs, 15 * 60 * 1000);
  assert.equal(calls, 1, '重启后冷却期内仍应拒绝触发');

  // 满一小时后允许再次触发
  const third = await engine.retestRemovedHost(HOST, {
    now: BASE + HOUR,
    check: async () => FULL_FAST,
    save: () => {},
  });
  assert.equal(third.ok, true);
  assert.equal(engine.state.hosts[0].status, 'fast');
});

test('同一镜像正在重新测试时拒绝并发触发', async () => {
  resetState([makeRemoved()]);
  let calls = 0;
  let release = null;
  const check = () => {
    calls += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  };

  const p1 = engine.retestRemovedHost(HOST, { now: BASE, check, save: () => {} });
  const r2 = await engine.retestRemovedHost(HOST, { now: BASE + 1000, check, save: () => {} });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'busy');
  assert.equal(calls, 1, '并发触发时只应启动一次检测');

  release(FULL_FAST);
  const r1 = await p1;
  assert.equal(r1.ok, true);
});

test('仅允许对 exists 且 status === removed 的节点触发', async () => {
  resetState([makeRemoved(), makeRemoved({ host: 'active.example.com', status: 'ok' })]);
  const rMissing = await engine.retestRemovedHost('missing.example.com', { check: async () => FULL_FAST, save: () => {} });
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.reason, 'not_found');

  const rActive = await engine.retestRemovedHost('active.example.com', { check: async () => FULL_FAST, save: () => {} });
  assert.equal(rActive.ok, false);
  assert.equal(rActive.reason, 'not_removed');
  assert.equal(engine.state.hosts[1].status, 'ok');
});

test('冷却纯函数与旧数据归一化', () => {
  assert.equal(engine.retestCooldown({}).allowed, true);
  assert.equal(engine.retestCooldown({ lastManualRetestAt: new Date(BASE).toISOString() }, BASE + 1000, HOUR).allowed, false);
  assert.equal(engine.retestCooldown({ lastManualRetestAt: new Date(BASE).toISOString() }, BASE + HOUR, HOUR).allowed, true);

  const oldHost = { host: 'old.example.com', status: 'removed' };
  engine.normalizeHostRecord(oldHost);
  assert.equal(oldHost.lastManualRetestAt, null);

  const kept = engine.normalizeHostRecord({ host: 'x.example.com', lastManualRetestAt: new Date(BASE).toISOString() });
  assert.equal(kept.lastManualRetestAt, new Date(BASE).toISOString());
});

test('snapshot 暴露冷却配置与节点冷却时间，且不污染持久化节点', () => {
  const now = Date.now();
  const h = makeRemoved({ lastManualRetestAt: new Date(now - 60000).toISOString() });
  resetState([h]);
  const snap = engine.snapshot();
  assert.equal(snap.manualRetestCooldownMs, config.manualRetestCooldownMs);
  const item = snap.hosts.find((x) => x.host === HOST);
  assert.ok(item.retestAvailableAt, '应给出冷却结束时间');
  assert.equal(item.lastManualRetestAt, h.lastManualRetestAt);
  assert.equal('retestAvailableAt' in h, false, '临时字段不应写回节点对象');
});
