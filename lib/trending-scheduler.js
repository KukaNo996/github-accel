'use strict';

/**
 * 热榜每日调度器（北京时间 07:00）
 *
 * 设计目标：
 *  1. 三份榜单（week → zh → all）每天只在 07:00 顺序刷新一次，串行抓取 GitHub，
 *     同一时刻最多只有一个刷新任务在跑，避免并发请求触发 GitHub 限流。
 *  2. 托管沙箱零访问时会回收进程，进程内定时器随之中断。因此除了对准 07:00 的
 *     定时器，还保留启动补跑与周期检查：只要当天 07:00 已过且当天还没成功刷新过，
 *     启动后 / 下一次检查就补跑这一轮。
 *  3. 按东八区自然日去重：最近一次完成调度的日期写入数据目录（DATA_DIR），
 *     同一天内多次重启、定时器抖动都不会重复抓取 GitHub。
 *  4. 07:00 之前不预热：缓存不存在时页面只显示「未就绪」，等当天 07:00 或补跑再抓取，
 *     避免首装/重启造成一天多次全量刷新。
 *  5. 单份榜单失败不影响其他榜单：继续刷新后续榜单，旧缓存回退与 stale 标记由
 *     lib/trending.js 的 refresh() 负责；整轮全部失败时按冷却时间有限重试，
 *     当天最多尝试 MAX_ATTEMPTS_PER_DAY 次。
 *
 * 判定逻辑（decide / scheduledAt / nextRunAt 等）都是可注入时间的纯函数，便于离线测试。
 */

const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./datadir');
const status = require('./status');
const trending = require('./trending');

const SCHEDULE_HOUR = 7; // 北京时间 07:00
const TYPES = ['week', 'zh', 'all']; // 顺序执行，禁止并发
const CHECK_MS = Math.max(60 * 1000, Number(process.env.TRENDING_CHECK_MS || 10 * 60 * 1000));
const RETRY_COOLDOWN_MS = 30 * 60 * 1000; // 整轮失败后的重试冷却
const MAX_ATTEMPTS_PER_DAY = 3; // 当天最多尝试轮次（含首次）
const ONTIME_WINDOW_MS = 10 * 60 * 1000; // 07:00 后 10 分钟内算准点，超出记为补跑

const STATE_FILE = path.join(DATA_DIR, 'trending-schedule.json');

const state = {
  lastSuccessDay: '',
  lastSuccessAt: 0,
  lastAttemptAt: 0,
  attemptDay: '',
  attempts: 0,
  lastOk: false,
  lastError: '',
};

let activeRun = null;
let checkTimer = null;
let atTimer = null;

/* ------------------------- 时间（纯函数） ------------------------- */

/** 东八区自然日：YYYY-MM-DD（与 lib/status.js 同一口径） */
function dayKey(ts = Date.now()) {
  return status.dayKey(ts);
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** 某个东八区自然日的 07:00 对应毫秒时间戳；显式 +08:00，不依赖进程 TZ */
function scheduledAt(day) {
  return Date.parse(`${day}T${String(SCHEDULE_HOUR).padStart(2, '0')}:00:00+08:00`);
}

/** 严格晚于 now 的下一个 07:00 时间戳 */
function nextRunAt(now = Date.now()) {
  const today = dayKey(now);
  const due = scheduledAt(today);
  return now < due ? due : scheduledAt(addDays(today, 1));
}

/** 距下一个 07:00 的毫秒数（至少 1 秒，避免定时器空转） */
function msUntilNextRun(now = Date.now()) {
  return Math.max(1000, nextRunAt(now) - now);
}

/**
 * 是否该跑当天这一轮。
 * @param {{now?:number,lastSuccessDay?:string,lastAttemptAt?:number,attemptDay?:string,attempts?:number,running?:boolean}} opts
 * @returns {{run:boolean,reason:string,day:string,nextInMs?:number}}
 */
function decide(opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const lastSuccessDay = opts.lastSuccessDay || '';
  const lastAttemptAt = opts.lastAttemptAt || 0;
  const attemptDay = opts.attemptDay || '';
  const attempts = opts.attempts || 0;
  const running = Boolean(opts.running);

  const day = dayKey(now);
  if (running) return { run: false, reason: 'busy', day };
  if (lastSuccessDay === day) return { run: false, reason: 'done', day };

  const dueAt = scheduledAt(day);
  if (now < dueAt) {
    // 07:00 前不预热：避免首装/重启导致一天多次全量刷新
    return { run: false, reason: 'before-schedule', day, nextInMs: dueAt - now };
  }
  if (attemptDay === day && attempts >= MAX_ATTEMPTS_PER_DAY) {
    return { run: false, reason: 'attempts-exhausted', day };
  }
  if (attemptDay === day && lastAttemptAt && now - lastAttemptAt < RETRY_COOLDOWN_MS) {
    return { run: false, reason: 'retry-cooldown', day, nextInMs: RETRY_COOLDOWN_MS - (now - lastAttemptAt) };
  }
  const onTime = now - dueAt <= ONTIME_WINDOW_MS;
  return { run: true, reason: onTime ? 'due' : 'missed', day };
}

/* ------------------------- 持久化 ------------------------- */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function hydrate() {
  const saved = readJson(STATE_FILE, null);
  if (!saved || typeof saved !== 'object') return;
  for (const k of Object.keys(state)) {
    if (saved[k] != null) state[k] = saved[k];
  }
}

function persist() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.warn('[trending-scheduler] 调度状态写入失败:', e.message);
  }
}

/* ------------------------- 执行 ------------------------- */

async function run(reason = 'schedule', day = dayKey(Date.now())) {
  if (activeRun) return activeRun;

  activeRun = (async () => {
    const startedAt = Date.now();
    if (state.attemptDay === day) state.attempts += 1;
    else {
      state.attemptDay = day;
      state.attempts = 1;
    }
    state.lastAttemptAt = startedAt;
    persist();

    console.log(`[trending-scheduler] 开始热榜每日刷新 ${day}（${reason}，第 ${state.attempts} 次尝试）`);

    const results = [];
    // 三份榜单顺序执行，任何一份抛错都不影响后续榜单
    for (const type of TYPES) {
      let r;
      try {
        r = await trending.refresh(type);
      } catch (e) {
        r = { ok: false, error: e.message || '刷新异常', data: null };
      }
      const item = {
        type,
        ok: Boolean(r && r.ok),
        stale: Boolean(r && r.stale),
        warning: (r && (r.warning || r.error)) || '',
      };
      results.push(item);

      if (item.ok && !item.stale) {
        console.log(`[trending-scheduler] ${type} 刷新成功：${((r.data && r.data.items) || []).length} 项`);
      } else if (item.ok && item.stale) {
        console.warn(`[trending-scheduler] ${type} 刷新失败，沿用旧缓存并标记 stale：${item.warning || '未知原因'}`);
      } else {
        console.warn(`[trending-scheduler] ${type} 刷新失败且无可用旧缓存：${item.warning || '未知原因'}`);
      }
    }

    const freshCount = results.filter((r) => r.ok && !r.stale).length;
    const failed = results.filter((r) => !r.ok || r.stale);
    const failedDesc = failed.map((r) => `${r.type}${r.warning ? `(${r.warning})` : ''}`).join('；');

    // 至少一份榜单更新成功即视为当天这一轮调度完成：同一天不再重复抓取，
    // 避免重启或定时器抖动把已成功的榜单再抓一遍。失败项在日志与 lastError 里留痕。
    if (freshCount > 0) {
      state.lastSuccessDay = day;
      state.lastSuccessAt = Date.now();
    }
    state.lastOk = freshCount > 0;
    state.lastError = failedDesc;
    persist();

    const costMs = Date.now() - startedAt;
    if (freshCount > 0) {
      console.log(
        `[trending-scheduler] 本轮完成 ${day}：${freshCount}/${TYPES.length} 份更新` +
          (failed.length ? `，失败/沿用旧缓存：${failedDesc}` : '') +
          `，耗时 ${costMs}ms`
      );
    } else {
      console.warn(
        `[trending-scheduler] 本轮全部失败 ${day}（第 ${state.attempts}/${MAX_ATTEMPTS_PER_DAY} 次），` +
          `冷却 ${Math.round(RETRY_COOLDOWN_MS / 60000)} 分钟后重试：${failedDesc || '未知原因'}，耗时 ${costMs}ms`
      );
    }

    return { ok: freshCount > 0, day, freshCount, results, costMs };
  })().finally(() => {
    activeRun = null;
  });

  return activeRun;
}

/** 到点才执行：定时器、启动补跑、周期检查都走这里，天然去重 */
async function tick(reason = 'timer', now = Date.now()) {
  const d = decide({
    now,
    lastSuccessDay: state.lastSuccessDay,
    lastAttemptAt: state.lastAttemptAt,
    attemptDay: state.attemptDay,
    attempts: state.attempts,
    running: Boolean(activeRun),
  });
  if (!d.run) return { ok: true, skipped: true, reason: d.reason, day: d.day, nextInMs: d.nextInMs };
  const r = await run(reason, d.day);
  return { ...r, reason: d.reason };
}

/* ------------------------- 启动与定时器 ------------------------- */

function armNext() {
  if (atTimer) clearTimeout(atTimer);
  const now = Date.now();
  const due = nextRunAt(now);
  // 留 1 秒余量，避免定时器提前触发时被判成「未到点」而跳过一整天
  const delay = Math.max(1000, due - now + 1000);
  atTimer = setTimeout(() => {
    tick('schedule', Math.max(Date.now(), due))
      .catch((e) => console.warn('[trending-scheduler] 定时刷新异常:', e.message))
      .finally(() => armNext());
  }, delay);
  atTimer.unref?.();
}

function start() {
  hydrate();
  if (checkTimer) clearInterval(checkTimer);
  if (atTimer) clearTimeout(atTimer);

  // 启动补跑：进程在 07:00 时未运行（托管沙箱被回收）时，起来后补当天这一轮；
  // 当天已成功过则由 decide 直接跳过，不会重复抓取。
  setTimeout(() => {
    tick('boot').catch((e) => console.warn('[trending-scheduler] 启动补跑异常:', e.message));
  }, 8000).unref?.();

  // 周期检查兜底：定时器抖动、休眠唤醒后仍能补跑
  checkTimer = setInterval(() => {
    tick('check').catch((e) => console.warn('[trending-scheduler] 周期检查异常:', e.message));
  }, CHECK_MS);
  checkTimer.unref?.();

  // 精确对准下一个北京时间 07:00
  armNext();
}

/** 只读调度状态（排查与测试用） */
function info(now = Date.now()) {
  return {
    timezone: 'Asia/Shanghai',
    hour: SCHEDULE_HOUR,
    types: TYPES.slice(),
    stateFile: STATE_FILE,
    lastSuccessDay: state.lastSuccessDay || null,
    lastSuccessAt: state.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : null,
    lastAttemptAt: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
    attemptsToday: state.attemptDay === dayKey(now) ? state.attempts : 0,
    lastOk: Boolean(state.lastOk),
    lastError: state.lastError || '',
    nextRunAt: new Date(nextRunAt(now)).toISOString(),
  };
}

module.exports = {
  start,
  tick,
  run,
  decide,
  info,
  dayKey,
  addDays,
  scheduledAt,
  nextRunAt,
  msUntilNextRun,
  TYPES,
  SCHEDULE_HOUR,
  RETRY_COOLDOWN_MS,
  MAX_ATTEMPTS_PER_DAY,
  STATE_FILE,
};
