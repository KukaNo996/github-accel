'use strict';

/**
 * 精简快照结构回归测试。
 *
 * 精简快照是「节点清单 / 状态清单 / 上报清单 / 监控清单 / 检测清单」的长期兜底，
 * 少一份清单意味着某一类数据在重装后彻底消失，所以用固定样例锁住结构。
 */

const test = require('node:test');
const assert = require('node:assert');

const { buildSlim } = require('../lib/backupjob');

/** 造一份贴近真实的备份包：state.json 原文 + hosts + reports + netcheck */
function fixture() {
  const state = {
    round: 55,
    updatedAt: '2026-12-08T10:00:00.000Z',
    startedAt: '2026-11-30T02:00:00.000Z',
    uptime: 123456,
    hosts: [
      {
        host: 'ghfast.top',
        name: 'GhFast',
        baseUrl: 'https://ghfast.top/',
        kind: 'download',
        source: 'seed',
        status: 'fast',
        httpCode: 200,
        latencyMs: 693,
        speedBps: 302080,
        checks: 59,
        okChecks: 56,
        failStreak: 0,
        slowStreak: 0,
        webOk: false,
        lastCheckedAt: '2026-12-08T09:59:00.000Z',
        lastOkAt: '2026-12-08T09:59:00.000Z',
        removedAt: null,
        removedReason: '',
      },
    ],
    logs: Array.from({ length: 600 }, (_, i) => ({ host: 'h' + i, ok: true, checkedAt: '2026-12-08T09:00:00.000Z' })),
    events: Array.from({ length: 120 }, (_, i) => ({ at: '2026-12-08T09:00:00.000Z', type: 'check', msg: 'm' + i })),
    trend: Array.from({ length: 48 }, (_, i) => ({ t: '2026-12-08T09:00:00.000Z', active: i, healthy: i })),
    compDaily: { d1: { req: 10 } },
    compHour: { h1: { req: 3 } },
    crawl: { at: '2026-12-08T08:00:00.000Z', added: 2 },
    crawlLog: Array.from({ length: 20 }, (_, i) => ({ at: '2026-12-08T08:00:00.000Z', added: i })),
    lastFullAt: '2026-12-08T09:00:00.000Z',
    lastSampleAt: '2026-12-08T09:30:00.000Z',
  };
  const netcheck = { checks: 10, direct: 3, partial: 7, blocked: 0, visitors: 2, latencySum: 2455, latencyCount: 4 };

  return {
    at: '2026-12-08T10:00:00.000Z',
    hosts: state.hosts,
    reports: [{ host: 'gh.jjj.gv.uy', at: '2026-12-08T09:00:00.000Z', status: 'approved', kindTested: 'download' }],
    site: { round: 55 },
    files: {
      'state.json': { raw: JSON.stringify(state) },
      'netcheck-stats.json': { raw: JSON.stringify(netcheck) },
    },
  };
}

test('五份清单齐全', () => {
  const s = buildSlim(fixture());
  assert.equal(s.kind, 'github-accel-slim');
  assert.equal(s.schemaVersion, 1);
  assert.ok(Array.isArray(s.nodes) && s.nodes.length, '节点清单缺失');
  assert.ok(Array.isArray(s.status) && s.status.length, '状态清单缺失');
  assert.ok(Array.isArray(s.reports) && s.reports.length, '上报清单缺失');
  assert.ok(s.monitor && typeof s.monitor === 'object', '监控清单缺失');
  assert.ok(s.netcheck && typeof s.netcheck === 'object', '检测清单缺失');
});

test('节点清单只留身份字段，状态清单只留判定字段', () => {
  const s = buildSlim(fixture());
  assert.deepEqual(Object.keys(s.nodes[0]).sort(), ['baseUrl', 'host', 'kind', 'name', 'source']);
  assert.ok(s.status[0].status === 'fast');
  assert.ok(s.status[0].speedBps === 302080);
  assert.ok(s.status[0].checks === 59);
  assert.ok(!('speedBps' in s.nodes[0]), '节点清单不该混入易变指标');
});

test('监控清单截断到上限，不把 600 条日志全搬进去', () => {
  const s = buildSlim(fixture());
  assert.equal(s.monitor.logs.length, 100, '日志应截断到 100 条');
  assert.equal(s.monitor.events.length, 60, '事件应截断到 60 条');
  assert.equal(s.monitor.crawlLog.length, 20);
  assert.equal(s.monitor.trend.length, 48, '趋势数据量小，应完整保留');
  assert.ok(s.monitor.compDaily.d1, '组件日统计不能丢');
});

test('体积显著小于全量，且带汇总计数', () => {
  const s = buildSlim(fixture());
  const bytes = Buffer.byteLength(JSON.stringify(s));
  assert.ok(bytes < 120 * 1024, `精简快照过大：${bytes} 字节`);
  assert.equal(s.counts.nodes, 1);
  assert.equal(s.counts.reports, 1);
  assert.equal(s.counts.checks, 59);
});

test('state.json 原文缺失时回落用 hosts 组装，不产生空快照', () => {
  const f = fixture();
  delete f.files['state.json'];
  const s = buildSlim(f);
  assert.equal(s.nodes.length, 1);
  assert.equal(s.nodes[0].host, 'ghfast.top');
  assert.equal(s.monitor.logs.length, 0, '没有状态原文时监控清单为空而不是报错');
});
