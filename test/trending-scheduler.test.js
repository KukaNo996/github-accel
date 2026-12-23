'use strict';

/**
 * 热榜每日调度回归测试。
 *
 * 背景：热榜不再由页面/请求触发刷新，改为每天北京时间 07:00 由调度器依次刷新
 * week → zh → all；托管沙箱在 07:00 未运行时需补跑，同一天不能重复抓取 GitHub。
 * 这里用可注入时间的纯函数覆盖到点判定与东八区自然日去重，
 * 再用临时数据目录 + 假的 trending.refresh 验证顺序执行、失败隔离与落盘去重。
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 必须在 require 业务模块之前指向临时目录，避免读写真实运行数据
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gha-trending-schedule-'));
process.env.DATA_DIR = TMP_DIR;

const scheduler = require('../lib/trending-scheduler');
const trending = require('../lib/trending');

after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响测试结果 */
  }
});

const at = (iso) => Date.parse(iso);

/* ---------------- 东八区自然日与 07:00 时刻 ---------------- */

test('东八区自然日：UTC 16:00 跨日切到次日', () => {
  assert.equal(scheduler.dayKey(at('2026-12-22T15:59:59Z')), '2026-12-22');
  assert.equal(scheduler.dayKey(at('2026-12-22T16:00:00Z')), '2026-12-23');
});

test('每日 07:00 按东八区计算（UTC 前一日 23:00）', () => {
  assert.equal(scheduler.scheduledAt('2026-12-23'), at('2026-12-22T23:00:00Z'));
  assert.equal(scheduler.scheduledAt('2026-12-23'), at('2026-12-23T07:00:00+08:00'));
});

test('nextRunAt 严格取下一个 07:00', () => {
  // 07:00 前 → 当天 07:00
  assert.equal(scheduler.nextRunAt(at('2026-12-23T06:59:00+08:00')), at('2026-12-23T07:00:00+08:00'));
  // 07:00 后 → 次日 07:00
  assert.equal(scheduler.nextRunAt(at('2026-12-23T07:00:01+08:00')), at('2026-12-24T07:00:00+08:00'));
  // 恰好 07:00 → 次日 07:00（严格大于 now）
  assert.equal(scheduler.nextRunAt(at('2026-12-23T07:00:00+08:00')), at('2026-12-24T07:00:00+08:00'));
  // 跨月/跨年
  assert.equal(scheduler.nextRunAt(at('2026-12-31T08:00:00+08:00')), at('2027-01-01T07:00:00+08:00'));
});

test('msUntilNextRun 始终为正且指向下一个 07:00', () => {
  const ms = scheduler.msUntilNextRun(at('2026-12-23T07:00:00+08:00'));
  assert.ok(ms > 0);
  // 恰好 07:00 时下一个 07:00 是次日
  assert.equal(ms, 24 * 3600 * 1000);
  assert.equal(scheduler.msUntilNextRun(at('2026-12-23T06:00:00+08:00')), 60 * 60 * 1000);
});

/* ---------------- 到点判定与当天去重 ---------------- */

test('07:00 前不触发：不做预热，避免一天多次全量刷新', () => {
  const d = scheduler.decide({ now: at('2026-12-23T06:59:59+08:00') });
  assert.equal(d.run, false);
  assert.equal(d.reason, 'before-schedule');
  assert.equal(d.day, '2026-12-23');
});

test('07:00 准点触发当天这一轮', () => {
  const d = scheduler.decide({ now: at('2026-12-23T07:00:00+08:00') });
  assert.equal(d.run, true);
  assert.equal(d.reason, 'due');
  assert.equal(d.day, '2026-12-23');
});

test('错过 07:00（进程被回收）后启动 / 下次检查补跑', () => {
  const d = scheduler.decide({ now: at('2026-12-23T11:30:00+08:00'), lastSuccessDay: '2026-12-22' });
  assert.equal(d.run, true);
  assert.equal(d.reason, 'missed');
  assert.equal(d.day, '2026-12-23');
});

test('当天已成功调度过：同一天多次重启 / 定时器抖动都不重复', () => {
  const d = scheduler.decide({
    now: at('2026-12-23T09:00:00+08:00'),
    lastSuccessDay: '2026-12-23',
  });
  assert.equal(d.run, false);
  assert.equal(d.reason, 'done');
});

test('前一天成功不影响次日 07:00 再次刷新', () => {
  const d = scheduler.decide({
    now: at('2026-12-24T07:00:00+08:00'),
    lastSuccessDay: '2026-12-23',
  });
  assert.equal(d.run, true);
  assert.equal(d.day, '2026-12-24');
});

test('已有刷新任务在跑时不叠加', () => {
  const d = scheduler.decide({ now: at('2026-12-23T09:00:00+08:00'), running: true });
  assert.equal(d.run, false);
  assert.equal(d.reason, 'busy');
});

test('整轮失败后进入重试冷却，冷却结束才允许重试', () => {
  const base = {
    lastSuccessDay: '2026-12-22',
    attemptDay: '2026-12-23',
    attempts: 1,
    lastAttemptAt: at('2026-12-23T07:00:00+08:00'),
  };
  // 5 分钟后：冷却中
  const cooling = scheduler.decide({ ...base, now: at('2026-12-23T07:05:00+08:00') });
  assert.equal(cooling.run, false);
  assert.equal(cooling.reason, 'retry-cooldown');
  assert.ok(cooling.nextInMs > 0);

  // 冷却结束后：允许补跑
  const ready = scheduler.decide({ ...base, now: at('2026-12-23T07:31:00+08:00') });
  assert.equal(ready.run, true);
  assert.equal(ready.reason, 'missed');
});

test('当天尝试次数耗尽后不再重试，次日恢复', () => {
  const base = {
    lastSuccessDay: '2026-12-22',
    attemptDay: '2026-12-23',
    attempts: scheduler.MAX_ATTEMPTS_PER_DAY,
    lastAttemptAt: at('2026-12-23T07:00:00+08:00'),
  };
  const d = scheduler.decide({ ...base, now: at('2026-12-23T23:00:00+08:00') });
  assert.equal(d.run, false);
  assert.equal(d.reason, 'attempts-exhausted');

  // 次日是新的一天，尝试次数不沿用
  const nextDay = scheduler.decide({ ...base, now: at('2026-12-24T07:00:00+08:00') });
  assert.equal(nextDay.run, true);
  assert.equal(nextDay.day, '2026-12-24');
});

test('北京时间零点后到 07:00 前属于新一天，不补跑也不重复', () => {
  const d = scheduler.decide({
    now: at('2026-12-23T00:30:00+08:00'),
    lastSuccessDay: '2026-12-22',
  });
  assert.equal(d.run, false);
  assert.equal(d.reason, 'before-schedule');
  assert.equal(d.day, '2026-12-23');
});

test('三份榜单顺序固定为 week → zh → all', () => {
  assert.deepEqual(scheduler.TYPES, ['week', 'zh', 'all']);
  assert.equal(scheduler.SCHEDULE_HOUR, 7);
});

/* ---------------- 执行：顺序、失败隔离、落盘去重 ---------------- */

test('run 按 week → zh → all 顺序串行执行，单份失败不影响其他榜单', async () => {
  const calls = [];
  let active = 0;
  const orig = trending.refresh;
  trending.refresh = async (type) => {
    active += 1;
    assert.equal(active, 1, '同一时刻只能有一个刷新任务在写缓存');
    calls.push(type);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    if (type === 'zh') return { ok: false, error: '模拟限流', data: null };
    return { ok: true, stale: false, data: { type, items: [1] } };
  };
  try {
    const r = await scheduler.run('test', '2026-12-23');
    assert.deepEqual(calls, ['week', 'zh', 'all']);
    assert.equal(r.ok, true);
    assert.equal(r.freshCount, 2);
    assert.equal(r.results.find((x) => x.type === 'zh').ok, false);
  } finally {
    trending.refresh = orig;
  }
});

test('完成一轮后把最近成功调度日期写入数据目录，同日 tick 直接跳过', async () => {
  const orig = trending.refresh;
  let called = 0;
  trending.refresh = async () => {
    called += 1;
    return { ok: true, stale: false, data: { type: 'week', items: [1] } };
  };
  try {
    const r = await scheduler.run('test', '2026-12-23');
    assert.equal(r.ok, true);
    assert.equal(called, 3, '一轮依次刷新三份榜单');

    const saved = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
    assert.equal(saved.lastSuccessDay, '2026-12-23');

    // 同一天晚些时候再检查（例如重启 / 定时器抖动）：不得再抓取
    const sameDay = await scheduler.tick('check', at('2026-12-23T15:00:00+08:00'));
    assert.equal(sameDay.skipped, true);
    assert.equal(sameDay.reason, 'done');
    assert.equal(called, 3, '当天已成功过，不应再次调用 refresh');
  } finally {
    trending.refresh = orig;
  }
});

test('整轮全部失败时不记为成功日期，便于冷却后补跑', async () => {
  const before = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  const orig = trending.refresh;
  trending.refresh = async () => ({ ok: false, error: 'GitHub 不可用', data: null });
  try {
    const r = await scheduler.run('test', '2026-12-25');
    assert.equal(r.ok, false);
    assert.equal(r.freshCount, 0);
  } finally {
    trending.refresh = orig;
  }
  const saved = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  assert.equal(saved.lastSuccessDay, before.lastSuccessDay, '全部失败不得推进成功日期');
  assert.equal(saved.attemptDay, '2026-12-25');
  assert.equal(saved.attempts, 1);
});

test('GET 只读缓存：没有缓存时返回未就绪空榜单，不调用 GitHub', async () => {
  // datadir 可能从远端备份恢复了旧榜单缓存，这里先清掉以模拟「首次部署尚无缓存」
  for (const name of ['trending-week.json', 'trending-all.json', 'trending-zh.json']) {
    fs.rmSync(path.join(TMP_DIR, name), { force: true });
  }
  const r = await trending.get('week');
  assert.equal(r.ok, true);
  assert.equal(r.ready, false);
  assert.deepEqual(r.data.items, []);
  assert.match(r.data.notice, /07:00/);
});

test('读取时透传上次刷新失败留下的 stale 告警', async () => {
  const file = path.join(TMP_DIR, 'trending-all.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: 'all',
      at: new Date().toISOString(),
      items: [{ fullName: 'a/b' }],
      stale: true,
      warning: '模拟限流',
    })
  );
  try {
    const r = await trending.get('all');
    assert.equal(r.ready, true);
    assert.equal(r.stale, true);
    assert.equal(r.warning, '模拟限流');
  } finally {
    fs.rmSync(file, { force: true });
  }
});
