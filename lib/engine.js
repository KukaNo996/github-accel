'use strict';

/**
 * 监测引擎：定时轮转检测 → 判定健康度 → 自动剔除 → 定期爬取新镜像 → 回写云数据库。
 */

const config = require('./config');
const store = require('./store');
const { SEED } = require('./catalog');
const { checkMirror, quickCheck } = require('./checks');
const { pool } = require('./net');
const { discover, verifyCandidates, normalizeHost } = require('./crawler');

const T = config.thresholds;
const CRAWL_REJECT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CRAWL_REJECT_MAX_ENTRIES = 500;

const state = {
  startedAt: new Date().toISOString(),
  updatedAt: null,
  round: 0,
  hosts: [],
  logs: [],
  events: [],
  trend: [],
  uptime: [],
  crawl: { lastAt: null, lastAttemptAt: null, sources: [], lastAdded: 0, lastError: '', rejected: {} },
  crawlLog: [],
  compDaily: {},
  compHour: {},
  progress: { running: false, done: 0, total: 0, phase: 'idle' },
  cloud: { lastSyncAt: null, ok: null, error: '' },
  lastFullAt: null,
  lastSampleAt: null,
  sampleCursor: 0,
  // 分片滚动复检：游标 + 本轮已测数量 + 统计
  shard: { cursor: 0, cycle: 0, testedInCycle: 0, lastBatchAt: null, lastCycleAt: null, batchSize: 0, percent: 0, total: 0 },
};

let lastManualRefresh = 0;
// 同一镜像的手动重新测试与自动复检互斥：避免同一 host 同时跑两轮完整检测
const checkingHosts = new Set();
// 爬取同一时刻只允许一轮，避免定时器与唤醒补偿/手动触发叠加请求
let crawlRunning = false;
let lastCrawlWakeAt = 0;
let lastManualCrawlAt = 0;
let roundTimer = null;
let shardTimer = null;
let sampleTimer = null;
let crawlTimer = null;
let statsTimer = null;
let subsTimer = null;
let syncTimer = null;
let quarantineTimer = null;
let quarantineBootTimer = null;

/* ------------------------------ 工具 ------------------------------ */

function nowIso() {
  return new Date().toISOString();
}

function pushEvent(type, host, msg) {
  state.events.unshift({ at: nowIso(), type, host: host || '', msg });
  if (state.events.length > config.maxEvents) state.events.length = config.maxEvents;
}

function pushLog(entry) {
  state.logs.unshift(entry);
  if (state.logs.length > config.maxLogs) state.logs.length = config.maxLogs;
}

function makeHost(seed) {
  const kind = seed.kind || 'download';
  const checks = Number(seed.checks) || 0;
  const okChecks = Number(seed.okChecks) || 0;
  return {
    host: String(seed.host || '').trim().toLowerCase(),
    name: seed.name || seed.host,
    baseUrl: seed.baseUrl || `https://${seed.host}/`,
    kind,
    source: seed.source || 'seed',
    status: seed.status || 'pending',
    httpCode: Number(seed.httpCode) || 0,
    latencyMs: Number(seed.latencyMs) || 0,
    speedBps: Number(seed.speedBps) || 0,
    checks,
    okChecks,
    failStreak: 0,
    slowStreak: 0,
    webOk: seed.webOk != null ? Boolean(seed.webOk) : false,
    lastCheckedAt: seed.lastCheckedAt || null,
    lastOkAt: seed.lastOkAt || null,
    removedAt: null,
    removedReason: '',
    lastQuarantineAt: null,
    lastManualRetestAt: null,
    detail: null,
  };
}

function findHost(host) {
  const key = String(host || '').trim().toLowerCase();
  if (!key) return undefined;
  return state.hosts.find((h) => String(h.host || '').trim().toLowerCase() === key);
}

function addHost(seed) {
  if (!seed || !seed.host) return null;
  const host = String(seed.host).trim().toLowerCase();
  if (!host || findHost(host)) return null;
  const h = makeHost({ ...seed, host });
  state.hosts.push(h);
  return h;
}

/**
 * 归一化单条节点记录（加载旧数据时补字段）。
 * lastManualRetestAt 必须随节点持久化，进程重启后仍据此计算每小时冷却。
 */
function normalizeHostRecord(h) {
  if (!h || typeof h !== 'object') return h;
  for (const k of ['checks', 'okChecks', 'failStreak', 'slowStreak']) {
    if (typeof h[k] !== 'number') h[k] = 0;
  }
  if (!h.detail) h.detail = null;
  if (typeof h.removedReason !== 'string') h.removedReason = '';
  if (typeof h.lastManualRetestAt !== 'string' || !h.lastManualRetestAt) h.lastManualRetestAt = null;
  return h;
}

/* ------------------------------ 初始化 ------------------------------ */

function initState() {
  const saved = store.load();

  if (saved) {
    state.hosts = saved.hosts || [];
    state.logs = saved.logs || [];
    state.events = saved.events || [];
    state.trend = saved.trend || [];
    state.uptime = Array.isArray(saved.uptime) ? saved.uptime : [];
    state.round = saved.round || 0;
    const savedCrawl = saved.crawl && typeof saved.crawl === 'object' ? saved.crawl : {};
    state.crawl = {
      lastAt: null,
      lastAttemptAt: null,
      sources: [],
      lastAdded: 0,
      lastError: '',
      ...savedCrawl,
      rejected:
        savedCrawl.rejected && typeof savedCrawl.rejected === 'object' ? savedCrawl.rejected : {},
    };
    if (!Array.isArray(state.crawl.sources)) state.crawl.sources = [];
    state.crawlLog = Array.isArray(saved.crawlLog) ? saved.crawlLog : [];
    state.compDaily = saved.compDaily && typeof saved.compDaily === 'object' ? saved.compDaily : {};
    state.compHour = saved.compHour && typeof saved.compHour === 'object' ? saved.compHour : {};
    state.startedAt = saved.startedAt || state.startedAt;
    state.updatedAt = saved.updatedAt || null;
    state.lastFullAt = saved.lastFullAt || null;
    state.lastSampleAt = saved.lastSampleAt || null;
    state.sampleCursor = Number.isFinite(saved.sampleCursor) ? saved.sampleCursor : 0;
    if (saved.shard && typeof saved.shard === 'object') {
      state.shard = { ...state.shard, ...saved.shard, cursor: Number(saved.shard.cursor) || 0 };
    }
  }

  // 种子补齐（含被持久化过但已下线的）
  for (const seed of SEED) addHost(seed);

  // 归一化遗留字段
  for (const h of state.hosts) normalizeHostRecord(h);
}

/* ------------------------------ 判定 ------------------------------ */

function evaluate(h, res) {
  h.checks += 1;
  h.lastCheckedAt = nowIso();
  h.httpCode = res.httpCode || 0;
  h.latencyMs = res.latencyMs || 0;
  h.speedBps = res.speedBps || 0;
  if (res.kind) h.kind = res.kind;
  // null 表示本轮未做页面检测，沿用上次结论
  if (res.webOk !== null && res.webOk !== undefined) h.webOk = Boolean(res.webOk);
  h.detail = res.detail || null;

  if (res.status === 'down') {
    h.failStreak += 1;
    h.slowStreak = 0;
    h.status = 'down';
    h.speedBps = 0; // 内容都拿不到时，测出的速度没有意义
  } else {
    h.failStreak = 0;
    h.lastOkAt = nowIso();
    h.okChecks += 1;
    h.status = res.status; // fast / ok / slow
    h.slowStreak = res.status === 'slow' ? h.slowStreak + 1 : 0;
  }

  // 自动剔除
  const failLimit = h.okChecks > 0 ? T.failThreshold : Math.max(2, T.failThreshold - 1);
  if (h.failStreak >= failLimit) {
    removeHost(h, `连续 ${h.failStreak} 次不可访问`);
  } else if (h.slowStreak >= T.slowThreshold) {
    removeHost(h, res.reason || '持续不达标');
  }

  pushLog({
    host: h.host,
    ok: h.status === 'fast' || h.status === 'ok' || h.status === 'slow',
    httpCode: h.httpCode,
    latencyMs: h.latencyMs,
    speedBps: h.speedBps,
    note: h.status === 'removed' ? h.removedReason : h.status,
    checkedAt: h.lastCheckedAt,
  });
}

function removeHost(h, reason) {
  if (h.status === 'removed') return;
  h.status = 'removed';
  h.removedAt = nowIso();
  h.removedReason = reason;
  h.lastQuarantineAt = null;
  pushEvent('remove', h.host, `已从目录剔除：${reason}`);
}

function restoreHost(h) {
  h.status = 'ok';
  h.removedAt = null;
  h.removedReason = '';
  h.failStreak = 0;
  h.slowStreak = 0;
  pushEvent('recover', h.host, '复检通过，已重新收录');
}

/* ------------------------------ 轮次 ------------------------------ */

/**
 * 抽样检测只刷新存活与延迟，不参与剔除判定：
 * 抽样样本小、偶发抖动多，用它判死会造成误剔除。
 * 剔除一律交给每小时的全量检测。
 */
function applySample(h, res) {
  h.checks += 1;
  h.lastCheckedAt = nowIso();
  h.lastProbeAt = h.lastCheckedAt;
  if (res && res.latencyMs) h.latencyMs = res.latencyMs;
  if (res && res.ok) {
    h.okChecks += 1;
    h.failStreak = 0; // 本轮活着即清零，避免全量前的瞬时抖动累积
    if (h.status === 'down') h.status = 'ok';
  }
  // 抽样失败不改状态、不累加 failStreak：交给全量检测判定
}

/**
 * @param {{mode?: 'full'|'sample'}} opts
 *   full   —— 全部节点完整检测（含测速），负责健康判定与剔除，每小时一次
 *   sample —— 每分钟随机抽 1 个节点做轻量校验，单站平均每小时仅命中 1~2 次
 */
async function runRound(opts = {}) {
  if (state.progress.running) return { started: false, reason: 'busy' };

  const mode = opts.mode === 'sample' ? 'sample' : 'full';
  const alive = state.hosts.filter((h) => h.status !== 'removed');

  let targets = alive;
  if (mode === 'sample') {
    // 随机抽取一个：长期看每个节点被抽中的概率均等，
    // 但单站不会在短时间内被重复请求，避免触发风控。
    if (!alive.length) return { started: false, reason: 'empty' };
    const pick = alive[Math.floor(Math.random() * alive.length)];
    targets = [pick];
    state.sampleCursor = (state.sampleCursor || 0) + 1;
  }

  state.progress = {
    running: true,
    done: 0,
    total: targets.length,
    phase: mode === 'sample' ? 'sampling' : 'checking',
  };

  await pool(targets, config.concurrency, async (h) => {
    try {
      // 抖动进一步拉大：同一时刻只会有极少数请求落到同一个站点
      await new Promise((r) => setTimeout(r, Math.random() * config.hostGapMs));

      if (mode === 'sample') {
        const q = await quickCheck(h.host, h.baseUrl);
        applySample(h, q);
      } else {
        const res = await checkMirror(h.host, h.baseUrl);
        evaluate(h, res);
      }
    } catch (e) {
      if (mode === 'full') {
        h.checks += 1;
        h.lastCheckedAt = nowIso();
        h.failStreak += 1;
        h.status = 'down';
      }
    } finally {
      state.progress.done += 1;
    }
  });

  // 被剔除镜像不再参与常规轮次，改由每 30 分钟的专项复检处理

  // 无论全量还是抽样，都刷新 updatedAt：状态页据此判断引擎是否存活
  state.updatedAt = nowIso();

  if (mode === 'full') {
    state.round += 1;
    state.lastFullAt = state.updatedAt;
    state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
    recordTrend();
  } else {
    state.lastSampleAt = state.updatedAt;
    state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
  }

  store.save(state);
  scheduleCloudSync();

  return { started: true, mode, round: state.round, hosts: targets.length };
}

/**
 * 分片规划（纯函数，便于测试）：
 * 按固定百分比从游标处取一批节点，跳过最近 hostMinGapMs 内已测过的节点。
 * 游标回绕表示已扫完一圈，可据此推进 cycle。
 *
 * @param {{hosts:Array, cursor:number, percent:number, minGapMs:number, now:number}} p
 * @returns {{batch:Array, cursor:number, scanned:number, wrapped:boolean, batchSize:number, total:number}}
 */
function planShard({ hosts, cursor = 0, percent = 20, minGapMs = 30 * 60 * 1000, now = Date.now() }) {
  const list = (hosts || []).filter((h) => h && h.status !== 'removed');
  const total = list.length;
  if (!total) return { batch: [], cursor: 0, scanned: 0, wrapped: false, batchSize: 0, total: 0 };

  const pct = Math.min(100, Math.max(1, Number(percent) || 20));
  const batchSize = Math.max(1, Math.min(total, Math.ceil((total * pct) / 100)));

  const start = ((Math.trunc(Number(cursor) || 0) % total) + total) % total;
  let i = start;
  let scanned = 0;
  let wrapped = false;
  const batch = [];

  while (scanned < total && batch.length < batchSize) {
    const h = list[i];
    const last = h.lastProbeAt ? new Date(h.lastProbeAt).getTime() : 0;
    if (now - last >= minGapMs) batch.push(h);
    i += 1;
    scanned += 1;
    if (i >= total) {
      i = 0;
      wrapped = true;
    }
  }

  return { batch, cursor: i, scanned, wrapped, batchSize, total };
}

/**
 * 执行一次分片复检：只测一批，不阻塞整目录。
 * 与全量的判定口径一致（checkMirror + evaluate），因此健康判定与剔除规则不变。
 */
async function runShard(reason = 'timer') {
  if (state.progress.running) return { started: false, reason: 'busy' };

  const now = Date.now();
  const plan = planShard({
    hosts: state.hosts,
    cursor: state.shard.cursor,
    percent: config.shardPercent,
    minGapMs: config.hostMinGapMs,
    now,
  });

  state.shard.percent = config.shardPercent;
  state.shard.total = plan.total;
  state.shard.batchSize = plan.batchSize;

  if (!plan.batch.length) {
    state.shard.lastBatchAt = nowIso();
    store.save(state);
    return { started: false, reason: 'cooling', total: plan.total };
  }

  state.progress = { running: true, done: 0, total: plan.batch.length, phase: 'sharding' };

  await pool(plan.batch, config.concurrency, async (h) => {
    try {
      await new Promise((r) => setTimeout(r, Math.random() * config.hostGapMs));
      const res = await checkMirror(h.host, h.baseUrl);
      evaluate(h, res);
      h.lastProbeAt = nowIso();
    } catch {
      h.checks += 1;
      h.lastCheckedAt = nowIso();
      h.lastProbeAt = nowIso();
      h.failStreak += 1;
      h.status = 'down';
    } finally {
      state.progress.done += 1;
    }
  });

  state.shard.cursor = plan.cursor;
  state.shard.testedInCycle += plan.batch.length;
  state.shard.lastBatchAt = nowIso();
  state.updatedAt = state.shard.lastBatchAt;

  // 游标回绕或本轮已覆盖全部节点 → 记一次完整覆盖
  if (plan.wrapped || state.shard.testedInCycle >= plan.total) {
    state.shard.cycle += 1;
    state.shard.testedInCycle = 0;
    state.shard.lastCycleAt = state.updatedAt;
    state.lastFullAt = state.updatedAt;
    state.round += 1;
    recordTrend();
  }

  state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
  store.save(state);
  scheduleCloudSync();

  return {
    started: true,
    reason,
    tested: plan.batch.length,
    batchSize: plan.batchSize,
    total: plan.total,
    cursor: state.shard.cursor,
    cycle: state.shard.cycle,
  };
}

/**
 * 把当前组件状态归档到当天与当前小时，供状态页按日/按小时展示。
 * 由独立心跳每分钟调用一次，与检测轮次解耦：全量轮次可能持续数分钟，
 * 若挂在轮次末尾归档，重启后的小时档会长时间全空。
 */
function recordComponentStats() {
  try {
    const status = require('./status');
    let tr = null;
    try {
      tr = require('./trending').status();
    } catch {
      /* 榜单未就绪时按降级处理 */
    }
    const comps = status.computeComponents({ snap: snapshot(), trendStatus: tr, uptimeSec: process.uptime() });

    // 进程刚启动、尚未完成任何检测轮次时，updatedAt 还是上一次运行留下的旧值，
    // 引擎会因「超出 3 个抽样周期」被判为 down。这属于「还没校验」，不是「服务不可用」，
    // 本条跳过引擎组件，避免每次重启都被记成一次宕机。
    const age = state.updatedAt ? Date.now() - new Date(state.updatedAt).getTime() : Infinity;
    const fresh = age <= config.roundIntervalMs * 3;
    const target = fresh ? comps : comps.filter((c) => c.key !== 'engine');

    status.recordComponents(state, target);
    // 归档即刻落盘（store.save 内部 1.5s 防抖合并），
    // 否则进程在下一轮结束前退出，本分钟的记录会丢。
    store.save(state);
  } catch (e) {
    console.warn('[status] 组件归档失败:', e.message);
  }
}

function recordTrend() {
  const active = state.hosts.filter((h) => h.status !== 'removed');
  const working = active.filter((h) => h.status === 'fast' || h.status === 'ok');
  const avgSpeed = working.length
    ? Math.round(working.reduce((s, h) => s + (h.speedBps || 0), 0) / working.length)
    : 0;
  const avgLatency = working.length
    ? Math.round(working.reduce((s, h) => s + (h.latencyMs || 0), 0) / working.length)
    : 0;

  state.trend.push({
    t: nowIso(),
    active: active.length,
    healthy: working.length,
    fast: active.filter((h) => h.status === 'fast').length,
    avgSpeedBps: avgSpeed,
    avgLatencyMs: avgLatency,
  });
  if (state.trend.length > config.maxTrendPoints) state.trend.shift();

  recordUptime(active, working);
}

/** 按小时聚合可用率，保留最近 31 天（供状态页 24h / 7d / 30d 视图） */
function recordUptime(active, working) {
  const h = new Date().toISOString().slice(0, 13);
  const a = active.length;
  const k = working.length;
  const last = state.uptime[state.uptime.length - 1];

  if (last && last.h === h) {
    last.a += a;
    last.k += k;
    last.n += 1;
  } else {
    state.uptime.push({ h, a, k, n: 1 });
    if (state.uptime.length > 744) state.uptime.shift();
  }
}

/* ------------------------------ 爬取 ------------------------------ */

/** 清理失败候选记录：过期删除、只保留最近若干条，防止状态文件膨胀 */
function pruneCrawlRejected(map, now = Date.now()) {
  const entries = [];
  for (const [host, rec] of Object.entries(map || {})) {
    if (!host) continue;
    const at = rec && typeof rec === 'object' ? new Date(rec.at || 0).getTime() : Number(rec) || 0;
    if (!Number.isFinite(at) || !at || now - at > CRAWL_REJECT_MAX_AGE_MS) continue;
    entries.push([
      host,
      rec && typeof rec === 'object'
        ? { at: new Date(at).toISOString(), fails: Math.max(1, Number(rec.fails) || 1) }
        : { at: new Date(at).toISOString(), fails: 1 },
    ]);
  }
  entries.sort((a, b) => new Date(b[1].at).getTime() - new Date(a[1].at).getTime());
  return Object.fromEntries(entries.slice(0, CRAWL_REJECT_MAX_ENTRIES));
}

async function runCrawl(opts = {}) {
  if (crawlRunning) {
    return { started: false, reason: 'busy', candidates: 0, added: 0, sources: state.crawl.sources || [] };
  }
  crawlRunning = true;

  const discoverFn = typeof opts.discover === 'function' ? opts.discover : discover;
  const verifyFn = typeof opts.verify === 'function' ? opts.verify : verifyCandidates;
  const checkFn = typeof opts.check === 'function' ? opts.check : checkMirror;
  const saveFn = typeof opts.save === 'function' ? opts.save : () => store.save(state);
  const ownsPhase = !state.progress.running;
  const prevPhase = state.progress.phase;
  if (ownsPhase) state.progress.phase = 'crawling';

  let candidates = [];
  let sources = [];
  let added = 0;
  const addedHosts = [];

  try {
    state.crawl.lastAttemptAt = nowIso();
    if (!state.crawl.rejected || typeof state.crawl.rejected !== 'object') state.crawl.rejected = {};

    const known = new Set();
    for (const h of state.hosts) {
      const key = String((h && h.host) || '').trim().toLowerCase();
      if (!key) continue;
      known.add(key);
      const norm = normalizeHost(key);
      if (norm) known.add(norm);
    }

    // 用当前最健康的几个镜像去取「需要转发的清单源」
    const proxies = state.hosts
      .filter((h) => h.status === 'fast' || h.status === 'ok')
      .sort((a, b) => (b.speedBps || 0) - (a.speedBps || 0))
      .slice(0, 3)
      .map((h) => h.baseUrl);

    const discovered = await discoverFn(known, proxies, {
      rejected: state.crawl.rejected,
      rejectCooldownMs: config.crawlRejectCooldownMs,
      max: config.crawlMaxCandidates,
    });
    candidates = Array.isArray(discovered && discovered.candidates) ? discovered.candidates : [];
    sources = Array.isArray(discovered && discovered.sources) ? discovered.sources : [];
    state.crawl.sources = sources;

    const verified = candidates.length ? await verifyFn(candidates) : [];
    const verifiedList = (Array.isArray(verified) ? verified : []).filter(
      (v) => v && v.host && v.ok !== false
    );
    const passed = new Set(verifiedList.map((v) => normalKey(v.host)));

    // 记录本轮未通过的候选，下一轮冷却期内不再重复撞同一批失效域名；
    // 同时清除已通过候选的失败记录，避免误伤后续重新出现。
    const at = nowIso();
    const rejected = state.crawl.rejected;
    for (const host of candidates) {
      const key = normalKey(host);
      if (passed.has(key)) {
        delete rejected[key];
        continue;
      }
      const prev = rejected[key];
      const prevFails = prev && typeof prev === 'object' ? Number(prev.fails) || 0 : prev ? 1 : 0;
      rejected[key] = { at, fails: prevFails + 1 };
    }
    state.crawl.rejected = pruneCrawlRejected(rejected, Date.parse(at) || Date.now());

    const newHosts = [];
    for (const v of verifiedList) {
      const h = addHost({
        ...v,
        source: 'discovered',
        status: v.status || 'ok',
        webOk: v.webOk != null ? v.webOk : v.kind === 'web' || v.kind === 'both',
      });
      if (!h) continue;
      added += 1;
      addedHosts.push(h.host);
      newHosts.push(h);
    }

    // 刚收录的节点立刻补一次完整检测：补齐速度/健康分档并走统一判定，
    // 避免以 pending 状态挂在列表底部、等下一轮分片才被看到。
    if (newHosts.length && opts.immediateCheck !== false) {
      const limit = Math.max(1, Math.min(newHosts.length, Number(opts.checkConcurrency) || 2));
      await pool(newHosts, limit, async (h) => {
        if (Number.isFinite(opts.hostGapMs) && opts.hostGapMs > 0) {
          await new Promise((r) => setTimeout(r, Math.random() * opts.hostGapMs));
        }
        try {
          const full = await checkFn(h.host, h.baseUrl);
          if (full) evaluate(h, full);
        } catch {
          /* 完整检测异常时保留 quickCheck 已确认的可用状态，等后续复检修正 */
        }
      });
    }

    state.crawl.lastAt = nowIso();
    state.crawl.lastAdded = added;
    const allSourcesFailed = sources.length > 0 && sources.every((s) => !s || !s.ok);
    state.crawl.lastError = allSourcesFailed ? '所有抓取来源均不可用' : '';

    // 记录本次爬取，供页面展示「AI 自动发现」过程
    state.crawlLog.unshift({
      at: state.crawl.lastAt,
      candidates: candidates.length,
      added,
      hosts: addedHosts.slice(0, 12),
      sources: sources.map((s) => ({ label: s.label, ok: Boolean(s.ok), found: s.found || 0 })),
    });
    if (state.crawlLog.length > 20) state.crawlLog.length = 20;

    if (added) pushEvent('crawl', '', `爬取到 ${added} 个新可用镜像`);
    return { started: true, candidates: candidates.length, added, sources, hosts: addedHosts };
  } catch (e) {
    state.crawl.lastError = (e && e.message) || '爬取异常';
    console.error('[engine] 爬取异常:', state.crawl.lastError);
    return {
      started: true,
      ok: false,
      error: state.crawl.lastError,
      candidates: candidates.length,
      added,
      sources,
    };
  } finally {
    crawlRunning = false;
    if (ownsPhase && state.progress.phase === 'crawling') state.progress.phase = prevPhase || 'idle';
    saveFn();
    scheduleCloudSync();
  }
}

function normalKey(host) {
  return String(host || '').trim().toLowerCase();
}

/* ------------------------------ 剔除镜像复检 ------------------------------ */

/**
 * 纯判定：已剔除镜像此刻是否处于手动重新测试冷却中。
 * 冷却依据持久化在节点上的 lastManualRetestAt，进程重启后同样生效。
 */
function retestCooldown(h, now = Date.now(), cooldownMs = config.manualRetestCooldownMs) {
  const last = h && h.lastManualRetestAt ? new Date(h.lastManualRetestAt).getTime() : 0;
  if (!last || !Number.isFinite(last)) return { allowed: true, waitMs: 0, nextAt: null };
  const nextMs = last + cooldownMs;
  if (now < nextMs) return { allowed: false, waitMs: nextMs - now, nextAt: new Date(nextMs).toISOString() };
  return { allowed: true, waitMs: 0, nextAt: null };
}

/**
 * 「成功率高」的已剔除镜像判定：
 * 基于节点历史统计 okChecks / checks，达到阈值且样本数不小于最小样本数。
 * 小样本（例如 checks=1、okChecks=1）不能据此判为高成功率，避免误用 15 分钟高频复检。
 */
function isHighSuccessHost(h) {
  const checks = Number(h && h.checks) || 0;
  const okChecks = Number(h && h.okChecks) || 0;
  if (checks < T.quarantineHighRateMinChecks || checks <= 0) return false;
  return okChecks / checks >= T.quarantineHighRateThreshold;
}

/** 单个已剔除镜像的复检间隔：高成功率 15 分钟，其余 30 分钟（均可在 config.thresholds 配置） */
function quarantineIntervalFor(h) {
  return isHighSuccessHost(h) ? T.quarantineHighRateRetryMs : T.quarantineRetryMs;
}

/**
 * 按节点各自的复检间隔筛出本轮到期的已剔除镜像。
 * - 到期依据 lastQuarantineAt（缺失时回退 removedAt），而不是剔除时间；
 * - 高成功率节点优先入选，其次按上次复检时间更早的优先，
 *   批量上限（默认 12）下高优先级节点不会被低优先级任务挤占。
 */
function planQuarantineDue(hosts = state.hosts, now = Date.now(), opts = {}) {
  const blocked = opts.checkingHosts instanceof Set ? opts.checkingHosts : checkingHosts;
  const configuredMax = Number.isFinite(T.quarantineMaxBatch) ? T.quarantineMaxBatch : 12;
  const maxBatch = Number.isFinite(opts.maxBatch) ? Math.max(0, opts.maxBatch) : configuredMax;
  const candidates = [];

  for (const h of hosts || []) {
    if (!h || h.status !== 'removed') continue;
    if (blocked.has(h.host)) continue;
    const lastRaw = h.lastQuarantineAt || h.removedAt;
    const parsed = lastRaw ? new Date(lastRaw).getTime() : 0;
    const lastMs = Number.isFinite(parsed) ? parsed : 0;
    const high = isHighSuccessHost(h);
    const intervalMs = high ? T.quarantineHighRateRetryMs : T.quarantineRetryMs;
    if (now - lastMs < intervalMs) continue;
    candidates.push({ h, high, lastMs });
  }

  candidates.sort((a, b) => {
    if (a.high !== b.high) return a.high ? -1 : 1;
    return a.lastMs - b.lastMs;
  });

  return candidates.slice(0, maxBatch).map((c) => c.h);
}

/**
 * 周期复检已剔除的镜像：
 * - 高成功率节点默认每 15 分钟到期，其余每 30 分钟到期；
 * - 完整检测通过（fast/ok）→ restoreHost + evaluate 自动重新收录并记录 recover 事件；
 * - 不通过或异常 → 保持 removed，更新原因与检测时间。
 * opts 仅用于单测注入时钟/检测函数/持久化函数，生产调用不传。
 */
async function runQuarantineSweep(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const detect = typeof opts.check === 'function' ? opts.check : checkMirror;
  const persist = typeof opts.save === 'function' ? opts.save : () => store.save(state);
  const gapMs = Number.isFinite(opts.gapMs) ? Math.max(0, opts.gapMs) : config.hostGapMs;

  // 到期判定用「上次复检时间」而不是剔除时间：
  // 否则每次扫描都会把同一批镜像全部重测一遍，等于给镜像站持续施压。
  const due = planQuarantineDue(state.hosts, now, {
    maxBatch: opts.maxBatch,
    checkingHosts: opts.checkingHosts,
  });

  if (!due.length) return { checked: 0, restored: 0 };

  const isoNow = new Date(now).toISOString();
  let restored = 0;
  await pool(due, 3, async (h) => {
    if (checkingHosts.has(h.host)) return;
    checkingHosts.add(h.host);
    try {
      if (gapMs > 0) await new Promise((r) => setTimeout(r, Math.random() * gapMs));
      h.lastQuarantineAt = isoNow;
      h.lastCheckedAt = isoNow;

      let full = null;
      let errMsg = '';
      try {
        full = await detect(h.host, h.baseUrl);
      } catch (e) {
        errMsg = (e && e.message) || '检测异常';
      }

      // 只有完整检测达标（内容正确且速度过线）才重新入库，
      // 仅「能连上」就恢复会让目录反复抖动。
      if (full && (full.status === 'fast' || full.status === 'ok')) {
        restoreHost(h);
        evaluate(h, full);
        restored += 1;
        pushEvent(
          'recover',
          h.host,
          `复检通过（${Math.round((full.speedBps || 0) / 1024)} KB/s · ${full.latencyMs} ms），已重新收录`
        );
      } else {
        // 失败只计一次检测（通过路径由 evaluate 计数），并更新原因与时间
        h.checks += 1;
        const detailReason = full
          ? full.reason || (full.status === 'slow' ? '速度或延迟不达标' : '检测未达标')
          : errMsg || '检测异常';
        h.removedReason = `复检未通过：${detailReason}`;
      }
    } finally {
      checkingHosts.delete(h.host);
    }
  });

  pushEvent('quarantine', '', `复检 ${due.length} 个已剔除镜像，恢复 ${restored} 个`);
  state.updatedAt = isoNow;
  persist();
  return { checked: due.length, restored };
}

/**
 * 手动重新测试单个已剔除镜像（每镜像每小时仅允许触发一次）。
 *
 * - 校验节点存在且 status === 'removed'；
 * - 与自动复检一致：执行完整检测 checkMirror，fast/ok 才算合格；
 * - 触发时即写入并持久化 lastManualRetestAt，重启进程也无法绕过冷却；
 * - 与自动复检共用 checkingHosts 互斥，同一 host 不会并发跑两次检测；
 * - 合格：restoreHost + evaluate，记录 recover 事件并立即保存；
 * - 不合格/异常：保持 removed，更新原因与检测时间并保存。
 *
 * @param {string|object} host 镜像域名或节点对象
 * @param {{now?: number|(()=>number), cooldownMs?: number, check?: Function, save?: Function}} [opts]
 */
async function retestRemovedHost(host, opts = {}) {
  const nowMs =
    typeof opts.now === 'function' ? Number(opts.now()) : Number.isFinite(opts.now) ? opts.now : Date.now();
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : config.manualRetestCooldownMs;
  const detect = typeof opts.check === 'function' ? opts.check : checkMirror;
  const persist = typeof opts.save === 'function' ? opts.save : () => store.save(state);

  const hostKey = typeof host === 'string' ? host : host && host.host;
  const h = hostKey ? findHost(hostKey) : null;
  if (!h) return { ok: false, reason: 'not_found', error: '镜像不在目录中' };
  if (h.status !== 'removed') {
    return { ok: false, reason: 'not_removed', host: h.host, error: '该镜像当前不是已剔除状态' };
  }
  if (checkingHosts.has(h.host)) {
    return { ok: false, reason: 'busy', host: h.host, error: '该镜像正在重新测试中，请稍后再试' };
  }

  const cd = retestCooldown(h, nowMs, cooldownMs);
  if (!cd.allowed) {
    return {
      ok: false,
      reason: 'cooldown',
      host: h.host,
      waitMs: cd.waitMs,
      nextAt: cd.nextAt,
      cooldownMs,
      error: '同一镜像每小时只能重新测试一次',
    };
  }

  checkingHosts.add(h.host);
  const triggeredAt = new Date(nowMs).toISOString();
  h.lastManualRetestAt = triggeredAt;
  // 顺延自动复检，避免紧接着被 30 分钟例检重复打扰
  h.lastQuarantineAt = triggeredAt;
  persist();

  try {
    let full = null;
    let errMsg = '';
    try {
      full = await detect(h.host, h.baseUrl);
    } catch (e) {
      errMsg = (e && e.message) || '检测异常';
    }

    if (full && (full.status === 'fast' || full.status === 'ok')) {
      restoreHost(h);
      evaluate(h, full);
      h.lastQuarantineAt = nowIso();
      pushEvent(
        'recover',
        h.host,
        `手动重新测试通过（${Math.round((full.speedBps || 0) / 1024)} KB/s · ${full.latencyMs || 0} ms），已重新收录`
      );
      persist();
      return {
        ok: true,
        host: h.host,
        restored: true,
        status: h.status,
        speedBps: h.speedBps || 0,
        latencyMs: h.latencyMs || 0,
        httpCode: h.httpCode || 0,
        checkedAt: h.lastCheckedAt,
        lastManualRetestAt: h.lastManualRetestAt,
        nextAt: new Date(nowMs + cooldownMs).toISOString(),
        cooldownMs,
        message: '重新测试通过，已重新收录',
      };
    }

    const detailReason = full
      ? full.reason || (full.status === 'slow' ? '速度或延迟不达标' : '检测未达标')
      : errMsg || '检测异常';
    h.checks += 1;
    h.lastCheckedAt = nowIso();
    if (full) {
      if (typeof full.httpCode === 'number') h.httpCode = full.httpCode;
      if (typeof full.latencyMs === 'number') h.latencyMs = full.latencyMs;
      h.speedBps = full.speedBps || 0;
    }
    h.removedReason = `重新测试未通过：${detailReason}`;
    pushEvent('retest', h.host, `手动重新测试未通过：${detailReason}`);
    persist();
    return {
      ok: false,
      reason: 'failed',
      host: h.host,
      restored: false,
      status: h.status,
      detailReason,
      error: h.removedReason,
      httpCode: h.httpCode || 0,
      latencyMs: h.latencyMs || 0,
      speedBps: h.speedBps || 0,
      checkedAt: h.lastCheckedAt,
      lastManualRetestAt: h.lastManualRetestAt,
      nextAt: new Date(nowMs + cooldownMs).toISOString(),
      cooldownMs,
    };
  } finally {
    checkingHosts.delete(h.host);
  }
}

/* ------------------------------ 用户上报 ------------------------------ */

/** 审核通过后把镜像加入目录并立即检测 */
async function addApprovedHost(seed) {
  if (!seed || !seed.host) return null;
  const exist = findHost(seed.host);
  if (exist) {
    // 曾被剔除的，直接恢复
    if (exist.status === 'removed') {
      restoreHost(exist);
      try {
        const full = await checkMirror(exist.host, exist.baseUrl);
        evaluate(exist, full);
      } catch {
        /* ignore */
      }
      store.save(state);
      return exist;
    }
    return exist;
  }

  const h = addHost({ ...seed, source: 'reported' });
  if (!h) return null;
  try {
    const full = await checkMirror(h.host, h.baseUrl);
    evaluate(h, full);
  } catch {
    h.status = 'pending';
  }
  pushEvent('add', h.host, '用户上报并通过审核，已收录');
  store.save(state);
  return h;
}

/* ------------------------------ 云同步 ------------------------------ */

function buildCloudPayload() {
  return {
    generatedAt: nowIso(),
    round: state.round,
    stats: stats(),
    hosts: state.hosts.map((h) => ({
      host: h.host,
      name: h.name,
      base_url: h.baseUrl,
      kind: h.kind,
      source: h.source,
      status: h.status,
      http_code: h.httpCode,
      latency_ms: h.latencyMs,
      speed_bps: h.speedBps,
      checks: h.checks,
      ok_checks: h.okChecks,
      fail_streak: h.failStreak,
      web_ok: h.webOk,
      last_checked_at: h.lastCheckedAt,
      last_ok_at: h.lastOkAt,
      removed_at: h.removedAt,
      removed_reason: h.removedReason || null,
    })),
    logs: state.logs.slice(0, 120).map((l) => ({
      host: l.host,
      ok: l.ok,
      http_code: l.httpCode,
      latency_ms: l.latencyMs,
      speed_bps: l.speedBps,
      note: l.note,
      checked_at: l.checkedAt,
    })),
  };
}

function scheduleCloudSync() {
  // 服务端直连云数据库会被网关以 401 invalid_client 拒绝，
  // 归档只写本地快照，不再向任何云服务发起请求。
  state.cloud = { mode: 'archive', lastSyncAt: state.cloud && state.cloud.lastSyncAt };
}

/* ------------------------------ 对外快照 ------------------------------ */

function stats() {
  // 工具站（portal）只提供 API/Clone/页面代理，不参与镜像测速排名，统计口径单独拆开
  const isTool = (h) => h.kind === 'portal';
  const mirrors = state.hosts.filter((h) => !isTool(h));
  const tools = state.hosts.filter(isTool);

  const alive = mirrors.filter((h) => h.status !== 'removed');
  const active = alive.filter((h) => h.status !== 'pending');
  const healthy = active.filter((h) => h.status === 'fast' || h.status === 'ok');
  const fast = active.filter((h) => h.status === 'fast');
  const web = active.filter((h) => h.webOk);
  const removed = mirrors.filter((h) => h.status === 'removed');
  const avgSpeed = healthy.length
    ? Math.round(healthy.reduce((s, h) => s + (h.speedBps || 0), 0) / healthy.length)
    : 0;
  const avgLatency = healthy.length
    ? Math.round(healthy.reduce((s, h) => s + (h.latencyMs || 0), 0) / healthy.length)
    : 0;

  return {
    total: mirrors.length,
    active: active.length,
    pending: alive.length - active.length,
    healthy: healthy.length,
    fast: fast.length,
    web: web.length,
    tools: tools.filter((h) => h.status !== 'removed').length,
    slow: active.filter((h) => h.status === 'slow').length,
    down: active.filter((h) => h.status === 'down').length,
    removed: removed.length,
    avgSpeedBps: avgSpeed,
    avgLatencyMs: avgLatency,
    bestSpeedBps: active.reduce((m, h) => Math.max(m, h.speedBps || 0), 0),
  };
}

function snapshot() {
  const order = { fast: 0, ok: 1, slow: 2, down: 3, pending: 4, removed: 5 };
  const sorted = [...state.hosts].sort((a, b) => {
    const d = (order[a.status] ?? 9) - (order[b.status] ?? 9);
    if (d !== 0) return d;
    return (b.speedBps || 0) - (a.speedBps || 0);
  });
  const nowMs = Date.now();
  const { rejected: _rejected, ...crawlView } = state.crawl;
  // 输出副本并附带手动重测冷却信息，不污染持久化节点字段
  const hosts = sorted.map((h) => {
    const last = h.lastManualRetestAt ? new Date(h.lastManualRetestAt).getTime() : 0;
    const nextMs = last ? last + config.manualRetestCooldownMs : 0;
    return {
      ...h,
      retesting: checkingHosts.has(h.host),
      retestAvailableAt: nextMs > nowMs ? new Date(nextMs).toISOString() : null,
    };
  });

  return {
    serverTime: nowIso(),
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    round: state.round,
    progress: state.progress,
    thresholds: T,
    checkIntervalMin: Math.round(config.roundIntervalMs / 60000),
    fullIntervalMin: Math.round(config.fullIntervalMs / 60000),
    lastFullAt: state.lastFullAt,
    lastSampleAt: state.lastSampleAt,
    // 分片滚动进度：前端据此展示「本轮已覆盖 x/y」，无需整体重扫
    shard: {
      cursor: state.shard.cursor,
      cycle: state.shard.cycle,
      testedInCycle: state.shard.testedInCycle,
      total: state.shard.total,
      batchSize: state.shard.batchSize,
      percent: config.shardPercent,
      lastBatchAt: state.shard.lastBatchAt,
      lastCycleAt: state.shard.lastCycleAt,
      intervalMin: Math.round(config.shardIntervalMs / 60000),
      minGapMin: Math.round(config.hostMinGapMs / 60000),
    },
    manualCooldownMin: Math.round(config.manualCooldownMs / 60000),
    manualRetestCooldownMs: config.manualRetestCooldownMs,
    manualRetestCooldownMin: Math.round(config.manualRetestCooldownMs / 60000),
    stats: stats(),
    hosts,
    trend: state.trend.slice(-24),
    uptime: state.uptime,
    events: state.events.slice(0, 40),
    crawl: { ...crawlView, running: crawlRunning },
    crawlLog: state.crawlLog.slice(0, 6),
    // 新收录的排在前面：state.hosts 按加入顺序追加，倒序截取才能看到最近一轮爬取结果
    discovered: state.hosts
      .filter((h) => h.source === 'discovered' || h.source === 'reported')
      .reverse()
      .slice(0, 12)
      .map((h) => ({
        host: h.host,
        name: h.name,
        status: h.status,
        source: h.source,
        speedBps: h.speedBps,
        latencyMs: h.latencyMs,
        lastCheckedAt: h.lastCheckedAt,
      })),
    cloud: state.cloud,
  };
}

/* ------------------------------ 调度 ------------------------------ */

function start() {
  initState();

  // 分片复检：每次只测一批，按 shardIntervalMs 错峰推进，永不整目录重扫
  const shardTick = async () => {
    try {
      await runShard('timer');
    } catch (e) {
      console.error('[engine] 分片复检异常:', e.message);
      state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
    }
  };

  const sampleTick = async () => {
    // 全量正在跑时跳过抽样，避免叠加请求把压力放大
    if (state.progress.running) return;
    try {
      await runRound({ mode: 'sample' });
    } catch (e) {
      console.error('[engine] 抽样检测异常:', e.message);
      state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
    }
  };

  setTimeout(async () => {
    const last = state.lastFullAt ? new Date(state.lastFullAt).getTime() : 0;
    const stale = !last || Date.now() - last >= config.fullIntervalMs;

    // 冷启动先跑一轮极轻量抽样：单节点、秒级返回，让 updatedAt 立刻刷新。
    // 否则重启后要先等全量扫完 80 多个节点（数分钟），这段时间状态页
    // 仍显示休眠前的旧时间戳，看起来像「服务没在跑」。
    await sampleTick();

    // 组件归档走独立心跳，与检测轮次解耦：
    // 全量轮次要扫完 80 多个节点、可能持续数分钟，若把归档挂在轮次结束，
    // 重启后的小时档会长时间全空，表现为状态页「已采集 0 个时段」。
    recordComponentStats();
    statsTimer = setInterval(recordComponentStats, 60 * 1000);

    // 冷启动最多推进一批分片，绝不整目录重扫：
    // 页面首次打开时只会看到少量节点被更新，其余保持旧值，随后按节奏滚动刷新。
    if (stale) shardTick();

    // 分片：每 shardIntervalMs 推进一批，多批合起来完成一次完整覆盖
    shardTimer = setInterval(shardTick, config.shardIntervalMs);

    // 抽样：按 roundIntervalMs（60 秒）一次，只做轻量校验，负责高频感知
    sampleTimer = setInterval(sampleTick, config.roundIntervalMs);

    // 已剔除镜像：按各自间隔到期复检（高成功率 15 分钟、其余 30 分钟）。
    // 扫描 tick 使用较短周期 quarantineSweepMs，否则 30 分钟才扫描一次会让 15 分钟策略失效。
    // 先清理旧定时器，避免重复调用 start() 时叠加出多个复检定时器。
    if (quarantineBootTimer) clearTimeout(quarantineBootTimer);
    if (quarantineTimer) clearInterval(quarantineTimer);
    quarantineBootTimer = setTimeout(() => {
      const quarantineTick = () =>
        runQuarantineSweep().catch((e) => console.warn('[engine] 复检异常:', e.message));
      quarantineTick();
      quarantineTimer = setInterval(quarantineTick, T.quarantineSweepMs);
    }, 6 * 60 * 1000);

    // 首轮之后再爬一次，避免一开始就占用检测带宽
    setTimeout(async () => {
      try {
        await runCrawl();
      } catch (e) {
        console.error('[engine] 爬取异常:', e.message);
      }
      crawlTimer = setInterval(async () => {
        try {
          await runCrawl();
        } catch (e) {
          console.error('[engine] 爬取异常:', e.message);
        }
      }, config.crawlIntervalMs);
    }, 20 * 1000);

    // 订阅源：每 5 分钟检查一次是否有到期来源，单个来源按其自身周期执行
    setTimeout(() => {
      const subsTick = () => {
        require('./subscriptions')
          .runDue()
          .catch((e) => console.warn('[engine] 订阅异常:', e.message));
      };
      subsTick();
      subsTimer = setInterval(subsTick, 5 * 60 * 1000);
    }, 90 * 1000);
  }, config.bootDelayMs);
}

/**
 * 请求驱动的陈旧补偿。
 *
 * 托管沙箱在零访问时回收进程，进程内的 setInterval 随之停摆：
 * 用户几小时不访问，回来看到的就是几小时前的数据，状态页也会出现整段空白。
 * 进程被唤醒后无法把休眠期间「补跑」，但可以让「有请求进来」本身成为触发器——
 * 数据陈旧超过阈值就立即补一轮，把延迟从「等下一个整点」降到「打开页面后几十秒」。
 *
 * 三重保护，避免变成频繁检测：
 *  1) 距上次唤醒不足 kickCooldownMs 直接返回（同一批页面请求只触发一次）
 *  2) 数据仍新鲜（age < kickStaleMs）不触发
 *  3) 已有轮次在跑不叠加
 */
let lastKickAt = 0;

/**
 * 纯判定：此刻是否应该补跑一轮，以及补全量还是抽样。
 * 抽出来便于单测——这段逻辑一旦写错，要么完全不补（用户看到旧数据），
 * 要么每来一个请求就触发一次（把镜像站打到风控）。
 */
function decideWake({ running, now, lastKickAt: lastKick, updatedAt, lastFullAt, staleMs, cooldownMs, fullIntervalMs, uptimeSec = Infinity }) {
  // 启动期交给 start() 处理：那边会先跑一轮单节点抽样把 updatedAt 刷新，
  // 再在后台补全量。若这里抢先触发全量，抽样会被 running 挡掉，
  // 反而让状态页继续显示休眠前的旧时间戳（正是用户看到的现象）。
  if (uptimeSec < 15) return { started: false, reason: 'booting' };
  if (running) return { started: false, reason: 'busy' };
  if (now - (lastKick || 0) < cooldownMs) return { started: false, reason: 'cooldown' };

  const lastRound = updatedAt ? new Date(updatedAt).getTime() : 0;
  const age = lastRound ? now - lastRound : Infinity;
  if (age < staleMs) return { started: false, reason: 'fresh' };

  const lastFull = lastFullAt ? new Date(lastFullAt).getTime() : 0;
  const mode = !lastFull || now - lastFull >= fullIntervalMs ? 'full' : 'sample';
  return { started: true, mode, ageMs: age };
}

/**
 * 纯判定：此刻是否应该补跑一次爬取。
 * 托管沙箱休眠唤醒后定时器会缺失，请求驱动的补偿让爬取也能尽快追上；
 * 同时用冷却时间避免每个请求都触发新的抓取。
 */
function decideCrawlWake(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : config.crawlWakeStaleMs;
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : config.crawlWakeCooldownMs;
  if (opts.uptimeSec != null && opts.uptimeSec < 15) return { started: false, reason: 'booting' };
  if (opts.running) return { started: false, reason: 'busy' };

  const lastAt = opts.lastAt ? new Date(opts.lastAt).getTime() : 0;
  const lastAttemptAt = opts.lastAttemptAt ? new Date(opts.lastAttemptAt).getTime() : 0;
  const lastWakeAt = Number.isFinite(opts.lastWakeAt) ? opts.lastWakeAt : 0;
  const lastTouch = Math.max(Number.isFinite(lastAttemptAt) ? lastAttemptAt : 0, lastWakeAt || 0);
  if (lastTouch && now - lastTouch < cooldownMs) return { started: false, reason: 'cooldown' };

  const age = lastAt && Number.isFinite(lastAt) ? now - lastAt : Infinity;
  if (age < staleMs) return { started: false, reason: 'fresh' };
  return { started: true, reason: 'stale', ageMs: age };
}

function wakeCrawlIfStale() {
  const now = Date.now();
  const d = decideCrawlWake({
    now,
    running: crawlRunning,
    lastAt: state.crawl.lastAt,
    lastAttemptAt: state.crawl.lastAttemptAt,
    lastWakeAt: lastCrawlWakeAt,
    staleMs: config.crawlWakeStaleMs,
    cooldownMs: config.crawlWakeCooldownMs,
    uptimeSec: process.uptime(),
  });
  if (!d.started) return d;
  lastCrawlWakeAt = now;
  runCrawl().catch((e) => console.warn('[engine] 爬取补偿异常:', (e && e.message) || e));
  return d;
}

function wakeIfStale() {
  const now = Date.now();
  // 爬取补偿独立于检测轮次，即使检测正在跑也应把过期的爬取任务补上
  const crawlWake = wakeCrawlIfStale();
  const d = decideWake({
    running: state.progress.running,
    now,
    lastKickAt,
    updatedAt: state.updatedAt,
    lastFullAt: state.lastFullAt,
    staleMs: config.kickStaleMs,
    cooldownMs: config.kickCooldownMs,
    fullIntervalMs: config.fullIntervalMs,
    uptimeSec: process.uptime(),
  });
  if (!d.started) return { ...d, crawl: crawlWake };

  lastKickAt = now;

  // 唤醒补偿最多推进一批分片：即便数据陈旧，也不在用户打开页面时整目录重测
  (d.mode === 'full' ? runShard('wake') : runRound({ mode: 'sample' })).catch((e) =>
    console.warn('[engine] 唤醒补偿异常:', e.message)
  );
  return { ...d, crawl: crawlWake };
}

function manualRefresh() {  const gap = Date.now() - lastManualRefresh;
  const cd = config.manualCooldownMs;
  if (gap < cd) {
    return { started: false, reason: 'cooldown', waitMs: cd - gap };
  }
  if (state.progress.running) return { started: false, reason: 'busy' };
  lastManualRefresh = Date.now();
  // 手动刷新也只推进一批分片：既让用户看到变化，又不整目录重测
  runShard('manual').catch((e) => console.error('[engine] 手动刷新异常:', e.message));
  return { started: true, mode: 'shard' };
}

/** 手动触发一次 AI 自动爬取（供接口/维护脚本调用，带冷却与并发保护） */
function manualCrawl(opts = {}) {
  if (crawlRunning) return { started: false, reason: 'busy' };
  const now = Date.now();
  const cd = config.crawlManualCooldownMs;
  const gap = now - lastManualCrawlAt;
  if (lastManualCrawlAt && gap < cd) {
    return { started: false, reason: 'cooldown', waitMs: cd - gap };
  }
  lastManualCrawlAt = now;
  runCrawl(opts).catch((e) => console.warn('[engine] 手动爬取异常:', (e && e.message) || e));
  return { started: true, mode: 'crawl' };
}

/** 已有镜像补充新能力（文件加速 ↔ 代理访问），不重复收录 */
function upgradeHostKind(host, type) {
  const h = findHost(host);
  if (!h) return null;
  h.kind = h.kind === type ? type : 'both';
  if (type === 'web') h.webOk = true;
  pushEvent('add', host, `实测补充能力：${type === 'web' ? '代理访问型' : '文件加速型'}`);
  store.save(state);
  return h;
}

/* ------------------------------ 订阅入库 ------------------------------ */

/**
 * 订阅源实测通过后入库。
 * 只做「新增」：已存在（无论状态）一律跳过，绝不覆盖现有节点数据。
 * @returns {object|null} 新增的节点，跳过时返回 null
 */
async function ingestCandidate(seed) {
  if (!seed || !seed.host) return null;
  if (findHost(seed.host)) return null;

  const h = addHost({
    host: seed.host,
    name: seed.name || seed.host,
    baseUrl: seed.baseUrl || `https://${seed.host}/`,
    kind: seed.kind || 'download',
    source: seed.source || 'discovered',
    sourceLabel: seed.sourceLabel || '',
  });
  if (!h) return null;

  try {
    const full = await checkMirror(h.host, h.baseUrl);
    evaluate(h, full);
  } catch {
    h.status = 'pending';
  }

  pushEvent('add', h.host, `订阅收录：${seed.sourceLabel || seed.source || '订阅源'}`);
  store.save(state);
  return h;
}

module.exports = {
  start,
  snapshot,
  manualRefresh,
  manualCrawl,
  wakeIfStale,
  wakeCrawlIfStale,
  decideWake,
  decideCrawlWake,
  runRound,
  runShard,
  planShard,
  runCrawl,
  pruneCrawlRejected,
  runQuarantineSweep,
  planQuarantineDue,
  quarantineIntervalFor,
  isHighSuccessHost,
  retestRemovedHost,
  retestCooldown,
  normalizeHostRecord,
  addApprovedHost,
  upgradeHostKind,
  ingestCandidate,
  state,
};
