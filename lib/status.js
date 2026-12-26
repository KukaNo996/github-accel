'use strict';

/**
 * 服务组件与可用性统计。
 * 组件判定原本写在 server.js 里，但每日归档需要引擎每轮写入，
 * 因此抽成独立模块，供接口与引擎共用同一套口径。
 */

const config = require('./config');

/** 启动缓冲（秒）：进程刚启动时旧时间戳必然超期，这段时间内按「初始化中」处理 */
const BOOT_GRACE_SEC = 10 * 60;

/** 以东八区自然日为准（受众在国内，日界线按本地时间切） */
function dayKey(ts) {
  const t = typeof ts === 'number' ? ts : Date.now();
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function monthKey(ts) {
  return dayKey(ts).slice(0, 7);
}

/** 小时键：YYYY-MM-DDTHH（东八区） */
function hourKey(ts) {
  const t = typeof ts === 'number' ? ts : Date.now();
  return dayKey(t) + 'T' + new Date(t + 8 * 3600 * 1000).toISOString().slice(11, 13);
}

function daysInMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * 计算七个组件的当前状态。
 * @param {{snap:object, trendStatus?:object, uptimeSec?:number, now?:number}} opts
 */
function computeComponents(opts = {}) {
  const snap = opts.snap || {};
  const now = opts.now || Date.now();
  const tr = opts.trendStatus || { week: { at: null, count: 0 }, all: { count: 0 } };
  const uptimeSec = opts.uptimeSec || 0;

  // 冷启动宽限：线上沙箱在无访问时回收容器，再次访问是新进程（uptime 归零），
  // 但快照时间戳仍是休眠前的。此时"陈旧"是休眠造成的，不是故障。
  // 只有进程持续运行超过宽限期仍无新检测，才按时间差判定降级/异常。
  const booting = uptimeSec < BOOT_GRACE_SEC;

  // 双节奏：抽样每分钟一次（用于快速判断存活），全量每小时一次（用于判定健康度）
  // 存活看「最近一次任意检测」，健康看「全量是否按时执行」，两者分开判断更准确。
  const sampleInterval = (snap.checkIntervalMin || Math.round(config.roundIntervalMs / 60000)) * 60000;
  const fullInterval = (snap.fullIntervalMin || Math.round(config.fullIntervalMs / 60000)) * 60000;
  const lastRound = snap.updatedAt ? new Date(snap.updatedAt).getTime() : 0;
  const age = lastRound ? now - lastRound : Infinity;
  const lastFull = snap.lastFullAt ? new Date(snap.lastFullAt).getTime() : 0;
  const fullAge = lastFull ? now - lastFull : Infinity;
  const st = snap.stats || {};
  const crawl = snap.crawl || {};

  return [
    {
      key: 'site',
      name: '网站与接口',
      status: 'operational',
      detail: `已运行 ${Math.floor(uptimeSec / 60)} 分钟`,
    },
    {
      key: 'engine',
      name: '镜像检测引擎',
      // 存活：最近一次抽样/全量在 3 个抽样周期内；
      // 降级：全量超过 2 个周期未执行（抽样仍在跑但健康判定滞后）
      // 冷启动宽限：进程刚起来（或沙箱休眠后唤醒）的前 10 分钟内，
      // 快照时间戳必然是休眠前的旧值，这是正常现象而非故障。
      // 此时只要历史上有过成功轮次就按正常显示，不闪红色也不误报降级；
      // 只有进程持续运行超过宽限期仍无新检测，才按时间差判定 down。
      status:
        age > sampleInterval * 3
          ? booting
            ? lastRound
              ? 'operational'
              : 'degraded'
            : 'down'
          : fullAge > fullInterval * 2
            ? // 启动期全量还没补完（扫描 80+ 节点需数分钟），此时判降级会让用户
              // 以为仍在故障。抽样已恢复就说明进程在正常工作，全量属于后台补齐。
              booting
              ? 'operational'
              : 'degraded'
            : 'operational',
      detail: !lastRound
        ? '尚未完成首轮'
        : age > sampleInterval * 3 && booting
          ? `休眠唤醒后等待首轮检测 · 上次为第 ${snap.round || 0} 轮`
          : booting && fullAge > fullInterval * 2
            ? `已恢复抽样 · 全量补跑中（上次为第 ${snap.round || 0} 轮）`
            : `第 ${snap.round || 0} 轮全量 · 最近检测 ${Math.max(0, Math.round(age / 60000))} 分钟前`,
    },
    {
      key: 'mirrors',
      name: '镜像目录',
      status: (st.healthy || 0) > 0 ? 'operational' : (st.active || 0) > 0 ? 'degraded' : 'down',
      detail: `${st.active || 0} 个在册 · ${st.healthy || 0} 个实测可用`,
    },
    {
      key: 'web',
      name: '网页代理',
      status: (st.web || 0) > 0 ? 'operational' : 'degraded',
      detail: st.web > 0 ? `${st.web} 个镜像支持代理访问` : '暂无镜像支持网页代理',
    },
    {
      key: 'crawler',
      name: 'AI 自动爬取',
      status: !crawl.lastAt
        ? 'degraded'
        : booting
          ? 'operational'
          : now - new Date(crawl.lastAt).getTime() <= config.crawlIntervalMs * 2
            ? crawl.lastError
              ? 'degraded'
              : 'operational'
            : now - new Date(crawl.lastAt).getTime() <= config.crawlIntervalMs * 4
              ? 'degraded'
              : 'down',
      detail: crawl.lastAt
        ? `${booting ? '休眠唤醒 · ' : ''}上次 ${Math.round(
            (now - new Date(crawl.lastAt).getTime()) / 60000
          )} 分钟前 · 新收录 ${crawl.lastAdded || 0} 个${
            crawl.lastError ? ` · ${String(crawl.lastError).slice(0, 60)}` : ''
          }`
        : crawl.lastAttemptAt
          ? `首次爬取未完成${crawl.lastError ? `：${String(crawl.lastError).slice(0, 60)}` : ''}`
          : '尚未执行首次爬取',
    },
    {
      key: 'trending',
      name: '榜单数据',
      // 热榜每天北京时间 07:00 刷新一次，新鲜度窗口按「一天 + 余量」判定；
      // 超过 26 小时仍无更新说明当天调度失败或进程长期未运行。
      status:
        (tr.week && tr.week.count) > 0 &&
        (booting || (tr.week.at && now - new Date(tr.week.at).getTime() < 26 * 60 * 60 * 1000))
          ? 'operational'
          : 'degraded',
      detail: `${booting && tr.week && tr.week.at ? '休眠唤醒 · ' : ''}周榜 ${
        (tr.week && tr.week.count) || 0
      } 项 · 总榜 ${(tr.all && tr.all.count) || 0} 项`,
    },
    {
      key: 'archive',
      name: '云端档案',
      status: 'operational',
      detail: '目录由本地快照归档',
    },
  ];
}

/** 每轮结束调用：把本轮组件状态累加到当天与当前小时 */
function recordComponents(state, comps, now = Date.now()) {
  if (!Array.isArray(comps) || !comps.length) return;
  const dk = dayKey(now);
  const hk = hourKey(now);

  if (!state.compDaily) state.compDaily = {};
  if (!state.compHour) state.compHour = {};

  const day = state.compDaily[dk] || (state.compDaily[dk] = {});
  const hour = state.compHour[hk] || (state.compHour[hk] = {});

  for (const c of comps) {
    const ok = c.status === 'operational';
    for (const bucket of [day, hour]) {
      const rec = bucket[c.key] || (bucket[c.key] = { t: 0, ok: 0 });
      rec.t += 1;
      if (ok) rec.ok += 1;
    }
  }

  // 只保留最近 90 天的日归档、7 天的小时归档
  const dkeys = Object.keys(state.compDaily).sort();
  while (dkeys.length > 90) delete state.compDaily[dkeys.shift()];

  const hkeys = Object.keys(state.compHour).sort();
  while (hkeys.length > 24 * 7) delete state.compHour[hkeys.shift()];
}

/** 有哪些月份有数据（升序） */
function months(state) {
  const set = new Set(Object.keys((state && state.compDaily) || {}).map((d) => d.slice(0, 7)));
  return [...set].sort();
}

/**
 * 某个月的按日可用性。
 * 没有采集的日期给 ratio=null，前端画成深灰格，而不是 0%（0% 会被误读成故障）。
 */
function monthly(state, comps, month) {
  const m = month || monthKey(Date.now());
  const total = daysInMonth(m);
  const daily = (state && state.compDaily) || {};
  const today = dayKey(Date.now());

  return {
    month: m,
    days: total,
    months: months(state),
    components: comps.map((c) => {
      let ok = 0;
      let t = 0;
      const days = [];
      for (let d = 1; d <= total; d += 1) {
        const key = `${m}-${String(d).padStart(2, '0')}`;
        const rec = (daily[key] || {})[c.key];
        if (rec && rec.t > 0) {
          ok += rec.ok;
          t += rec.t;
          days.push({ d: key, ratio: rec.ok / rec.t, samples: rec.t });
        } else {
          days.push({ d: key, ratio: null, samples: 0, future: key > today });
        }
      }
      return {
        ...c,
        uptimePct: t ? Math.round((ok / t) * 1000) / 10 : null,
        samples: t,
        days,
      };
    }),
  };
}

/**
 * 最近 N 小时的按小时可用性（默认 24 小时）。
 * 与按天视图共用同一套组件，格子含义只是时间粒度不同。
 */
function hourly(state, comps, hours = 24) {
  const span = Math.max(1, Math.min(Number(hours) || 24, 24 * 7));
  const src = (state && state.compHour) || {};
  const now = Date.now();
  const slotOf = (ts) => hourKey(ts);

  // 从当前整点往前推 span 个格子
  const base = now - (now % 3600000);
  const keys = [];
  for (let i = span - 1; i >= 0; i -= 1) keys.push(slotOf(base - i * 3600000));

  return {
    hours: span,
    components: comps.map((c) => {
      let ok = 0;
      let t = 0;
      const cells = keys.map((k) => {
        const rec = (src[k] || {})[c.key];
        if (rec && rec.t > 0) {
          ok += rec.ok;
          t += rec.t;
          return { k, ratio: rec.ok / rec.t, samples: rec.t };
        }
        return { k, ratio: null, samples: 0 };
      });
      return {
        ...c,
        uptimePct: t ? Math.round((ok / t) * 1000) / 10 : null,
        samples: t,
        cells,
      };
    }),
  };
}

module.exports = {
  computeComponents,
  recordComponents,
  monthly,
  hourly,
  months,
  dayKey,
  hourKey,
  monthKey,
  daysInMonth,
};
