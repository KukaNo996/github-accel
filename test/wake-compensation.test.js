'use strict';

/**
 * 请求驱动唤醒补偿的判定逻辑。
 *
 * 背景：线上托管沙箱在零访问时回收进程，进程内的 setInterval 随之停摆，
 * 用户隔几小时回来看到的是旧数据，状态页出现整段空白。
 * 补偿机制让「有请求进来」成为更新触发器——但必须严格节流，
 * 否则页面一次加载会连发多个请求，等于把镜像站打成高频探测。
 */

const test = require('node:test');
const assert = require('node:assert');

const { decideWake } = require('../lib/engine');

const BASE = {
  running: false,
  now: 1_700_000_000_000,
  lastKickAt: 0,
  staleMs: 8 * 60 * 1000,
  cooldownMs: 3 * 60 * 1000,
  fullIntervalMs: 60 * 60 * 1000,
};

const minutesAgo = (m) => new Date(BASE.now - m * 60 * 1000).toISOString();

test('数据仍新鲜时不触发补偿', () => {
  const d = decideWake({
    ...BASE,
    updatedAt: minutesAgo(2),
    lastFullAt: minutesAgo(2),
  });
  assert.equal(d.started, false);
  assert.equal(d.reason, 'fresh');
});

test('数据陈旧且超过全量周期时补全量', () => {
  const d = decideWake({
    ...BASE,
    updatedAt: minutesAgo(180),
    lastFullAt: minutesAgo(180),
  });
  assert.equal(d.started, true);
  assert.equal(d.mode, 'full');
});

test('数据陈旧但未跨全量周期时只补抽样', () => {
  const d = decideWake({
    ...BASE,
    updatedAt: minutesAgo(20),
    lastFullAt: minutesAgo(20),
  });
  assert.equal(d.started, true);
  assert.equal(d.mode, 'sample');
});

test('已有轮次在跑时不叠加', () => {
  const d = decideWake({
    ...BASE,
    running: true,
    updatedAt: minutesAgo(180),
    lastFullAt: minutesAgo(180),
  });
  assert.equal(d.started, false);
  assert.equal(d.reason, 'busy');
});

test('冷却期内不重复触发（页面一次加载会连发多个请求）', () => {
  const d = decideWake({
    ...BASE,
    lastKickAt: BASE.now - 60 * 1000, // 1 分钟前刚触发过
    updatedAt: minutesAgo(180),
    lastFullAt: minutesAgo(180),
  });
  assert.equal(d.started, false);
  assert.equal(d.reason, 'cooldown');
});

test('冷却结束后允许再次触发', () => {
  const d = decideWake({
    ...BASE,
    lastKickAt: BASE.now - 4 * 60 * 1000, // 超过 3 分钟冷却
    updatedAt: minutesAgo(180),
    lastFullAt: minutesAgo(180),
  });
  assert.equal(d.started, true);
});

test('从未检测过的全新进程按全量处理', () => {
  const d = decideWake({
    ...BASE,
    updatedAt: null,
    lastFullAt: null,
  });
  assert.equal(d.started, true);
  assert.equal(d.mode, 'full');
});

test('启动后 15 秒内交给 start() 处理，不抢先触发', () => {
  // 若这里抢跑全量，start() 里的快速抽样会被 running 挡掉，
  // 状态页会继续显示休眠前的旧时间戳——正是要修的现象。
  const d = decideWake({
    ...BASE,
    uptimeSec: 5,
    updatedAt: minutesAgo(180),
    lastFullAt: minutesAgo(180),
  });
  assert.equal(d.started, false);
  assert.equal(d.reason, 'booting');
});
