'use strict';

/**
 * 组件归档回归测试。
 * 背景：小时档曾因「只在全量轮次归档 + 启动不恢复 compHour」而长期为空，
 * 状态页显示「已采集 0 个时段」。这里锁住三个关键行为。
 */

const test = require('node:test');
const assert = require('node:assert');
const status = require('../lib/status');

const COMPS = [
  { key: 'site', name: '网站与接口', status: 'operational' },
  { key: 'engine', name: '镜像检测引擎', status: 'degraded' },
];

test('每轮归档同时写入按日与按小时两份', () => {
  const state = {};
  const now = Date.now();
  status.recordComponents(state, COMPS, now);

  const dk = status.dayKey(now);
  const hk = status.hourKey(now);

  assert.ok(state.compDaily[dk], '应写入当日归档');
  assert.ok(state.compHour[hk], '应写入当前小时归档');
  assert.equal(state.compDaily[dk].site.t, 1);
  assert.equal(state.compDaily[dk].site.ok, 1);
  assert.equal(state.compHour[hk].engine.t, 1);
  assert.equal(state.compHour[hk].engine.ok, 0, 'degraded 不计入 ok');
});

test('同小时内多次归档累加到同一格', () => {
  const state = {};
  const now = Date.now();
  status.recordComponents(state, COMPS, now);
  status.recordComponents(state, COMPS, now);

  const hk = status.hourKey(now);
  assert.equal(state.compHour[hk].site.t, 2);
  assert.equal(state.compHour[hk].site.ok, 2);
});

test('hourly 能读到刚归档的样本，并给出可用率', () => {
  const state = {};
  status.recordComponents(state, COMPS, Date.now());

  const h = status.hourly(state, COMPS, 24);
  const site = h.components.find((c) => c.key === 'site');
  const covered = site.cells.filter((c) => c.ratio != null);

  assert.equal(covered.length, 1, '最近 24 小时应覆盖到当前这一格');
  assert.equal(site.samples, 1);
  assert.equal(site.uptimePct, 100);
});

test('状态里没有 compHour 时不抛错（旧快照兼容）', () => {
  const state = { compDaily: {} };
  const h = status.hourly(state, COMPS, 24);
  assert.equal(h.components[0].samples, 0);
  assert.ok(h.components[0].cells.every((c) => c.ratio == null));
});

test('小时归档保留上限为 7 天', () => {
  const state = {};
  const base = Date.now();
  // 造 200 个连续小时
  for (let i = 0; i < 200; i += 1) {
    status.recordComponents(state, COMPS, base - i * 3600 * 1000);
  }
  assert.ok(Object.keys(state.compHour).length <= 24 * 7);
});

test('启动缓冲期内引擎显示降级而非异常', () => {
  const snap = {
    updatedAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(), // 6 小时前的旧时间戳
    lastFullAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(),
    round: 12,
    stats: {},
  };

  // 进程刚起 30 秒：应判为「启动后首轮检测进行中」，不是 down
  const booting = status
    .computeComponents({ snap, uptimeSec: 30 })
    .find((c) => c.key === 'engine');
  assert.equal(booting.status, 'degraded');
  assert.match(booting.detail, /启动后首轮检测进行中/);

  // 进程已运行 30 分钟仍无新检测：这时才算真的异常
  const stale = status
    .computeComponents({ snap, uptimeSec: 30 * 60 })
    .find((c) => c.key === 'engine');
  assert.equal(stale.status, 'down');
});
