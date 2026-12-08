'use strict';

/**
 * 运行期数据目录
 *
 * 部署平台每次发布都会上传整个项目目录，若运行期数据写在项目内的 data/，
 * 发布会用本地旧快照覆盖线上累积数据（上报记录、节点状态全部回滚）。
 *
 * 因此：
 *   - 运行期数据写在项目目录之外的**持久**位置。早先用 os.tmpdir()，
 *     但容器每次重新发布都会清空 /tmp，导致线上累积数据全丢、
 *     再按仓库里那份可能已过时数周的 backups/latest.json 重建。
 *     改为用户主目录下的固定路径（容器里就是挂载卷），重启与发布都不受影响；
 *   - 初始化数据优先级：最近一份每日备份 → 仓库内 backups/latest.json → seed/ 干净基线。
 *     每日备份由 lib/backupjob.js 产出，含节点全量状态与上报记录，
 *     比仓库快照新得多，能最大限度避免「回退到几周前」；
 *   - 不读取本地调试用的 data/，本地测试数据不会影响线上。
 *
 * 覆盖方式：DATA_DIR=/path/to/dir（本地调试想复用 data/ 时可显式指定）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SEED_DIR = path.join(ROOT, 'seed');
const BACKUP_FILE = path.join(ROOT, 'backups', 'latest.json');
/** 每日备份目录：默认与 lib/backupjob.js 保持一致，可用 BACKUP_DIR 覆盖 */
const DAILY_DIR = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : path.join(ROOT, 'backups', 'daily');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(os.homedir(), '.github-accel-data');

/** 关键文件：只要缺其一就视为未初始化，需要导入初始数据 */
const KEY_FILES = ['state.json', 'reports.json'];

/**
 * 用仓库内的线上快照初始化（首次部署的主路径）。
 *
 * 快照结构：{ state: {...}, reports: [...] }，与运行期 state.json / reports.json 一致，
 * 因此可以直接落地，不需要额外转换。目标文件已存在时不覆盖，保护运行期数据。
 *
 * @returns {boolean} 是否成功导入了快照
 */
function importBackupIfNeeded() {
  if (!fs.existsSync(BACKUP_FILE)) return false;
  try {
    const snap = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
    const state = snap && snap.state;
    if (!state || !Array.isArray(state.hosts) || !state.hosts.length) {
      console.warn('[datadir] 备份快照缺少有效 state.hosts，改用种子初始化');
      return false;
    }

    let imported = 0;
    const writeIfAbsent = (name, payload) => {
      const to = path.join(DATA_DIR, name);
      if (fs.existsSync(to)) return;
      fs.writeFileSync(to, JSON.stringify(payload));
      imported += 1;
    };

    writeIfAbsent('state.json', state);

    const reports = Array.isArray(snap.reports) ? snap.reports : [];
    writeIfAbsent('reports.json', reports);

    if (imported) {
      // 来源单独落盘：state.json 由引擎按固定字段回写，写在里面会被覆盖
      try {
        fs.writeFileSync(
          path.join(DATA_DIR, 'import.json'),
          JSON.stringify(
            {
              source: 'backups/latest.json',
              exportedAt: snap.exportedAt || null,
              hosts: state.hosts.length,
              reports: reports.length,
              importedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        );
      } catch {
        /* 标记写失败不影响初始化 */
      }
      console.log(
        `[datadir] 已从线上快照初始化 ${DATA_DIR}：${state.hosts.length} 个节点、${reports.length} 条上报记录（快照时间 ${snap.exportedAt || '未知'}）`,
      );
    }
    return imported > 0;
  } catch (e) {
    console.warn('[datadir] 备份导入失败，将退回种子初始化:', e.message);
    return false;
  }
}

/** 在每日备份目录里挑最新一份可用快照（文件名 github-accel-YYYYMMDD-HHmmss.json） */
function latestDailyBackup() {
  try {
    if (!fs.existsSync(DAILY_DIR)) return null;
    const names = fs
      .readdirSync(DAILY_DIR)
      .filter((n) => /^github-accel-\d{8}-\d{6}\.json$/.test(n))
      .sort()
      .reverse();
    // 最新一份可能正被写入而解析失败，向下多试几份
    for (const n of names.slice(0, 3)) {
      try {
        const b = JSON.parse(fs.readFileSync(path.join(DAILY_DIR, n), 'utf8'));
        if (b && Array.isArray(b.hosts) && b.hosts.length) return { file: n, bundle: b };
      } catch {
        /* 损坏就试下一份 */
      }
    }
  } catch {
    /* 目录不可读 */
  }
  return null;
}

/**
 * 用最近一份每日备份恢复运行期数据。
 *
 * 这份备份是本进程自己产出的（含节点全量状态与上报记录），
 * 比仓库里的 backups/latest.json 新得多——发布导致运行期目录被清空时，
 * 靠它才能恢复到「上一次备份时刻」，而不是回退到几周前。
 */
function importFromDaily() {
  const found = latestDailyBackup();
  if (!found) return false;
  const { file, bundle } = found;

  // 优先用备份里 state.json 的原文（逐字节还原，字段最完整）
  let state = null;
  const raw = bundle.files && bundle.files['state.json'] && bundle.files['state.json'].raw;
  if (raw) {
    try {
      state = JSON.parse(raw);
    } catch {
      state = null;
    }
  }
  // 原文缺失或损坏时，用备份里的节点列表拼一个最小可用状态
  if (!state || !Array.isArray(state.hosts) || !state.hosts.length) {
    state = {
      hosts: bundle.hosts,
      updatedAt: bundle.at,
      round: (bundle.site && bundle.site.round) || 0,
      startedAt: (bundle.site && bundle.site.startedAt) || null,
    };
  }

  let imported = 0;
  const writeIfAbsent = (name, payload) => {
    const to = path.join(DATA_DIR, name);
    if (fs.existsSync(to)) return;
    fs.writeFileSync(to, JSON.stringify(payload));
    imported += 1;
  };

  writeIfAbsent('state.json', state);
  const rep = Array.isArray(bundle.reports) ? bundle.reports : [];
  writeIfAbsent('reports.json', rep);

  if (imported) {
    try {
      fs.writeFileSync(
        path.join(DATA_DIR, 'import.json'),
        JSON.stringify(
          {
            source: `backups/daily/${file}`,
            exportedAt: bundle.at || null,
            hosts: (state.hosts || []).length,
            reports: rep.length,
            importedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
    } catch {
      /* 标记写失败不影响初始化 */
    }
    console.log(
      `[datadir] 已从每日备份恢复 ${DATA_DIR}：${(state.hosts || []).length} 个节点、${rep.length} 条上报记录（备份时间 ${bundle.at || '未知'}）`,
    );
  }
  return imported > 0;
}

function seedIfNeeded() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const initialized = KEY_FILES.every((f) => fs.existsSync(path.join(DATA_DIR, f)));
    if (initialized) {
      applySeedMerge();
      return;
    }

    // 首次启动：最近一份每日备份 → 仓库快照 → 缺失文件再用 seed 补齐（均不覆盖已有文件）
    const fromDaily = importFromDaily();
    const fromBackup = fromDaily || importBackupIfNeeded();
    if (!fs.existsSync(SEED_DIR)) {
      if (!fromBackup) console.warn('[datadir] 既无备份也无种子，将以空数据启动');
      return;
    }

    for (const name of fs.readdirSync(SEED_DIR)) {
      const from = path.join(SEED_DIR, name);
      const to = path.join(DATA_DIR, name);
      try {
        if (!fs.statSync(from).isFile()) continue;
        if (fs.existsSync(to)) continue; // 已存在的不覆盖，保护运行期数据
        fs.copyFileSync(from, to);
      } catch (e) {
        console.warn(`[datadir] 种子导入失败 ${name}: ${e.message}`);
      }
    }
    console.log(
      fromBackup
        ? `[datadir] 已用种子补齐缺失文件 ${DATA_DIR}`
        : `[datadir] 已从种子初始化 ${DATA_DIR}`,
    );
    applySeedMerge();
  } catch (e) {
    console.warn('[datadir] 初始化失败:', e.message);
  }
}

/**
 * 种子补全（只增不覆盖）
 *
 * seed/state.json 里带 seedForcedAt 时，把种子里「运行期还没有的节点」补进运行期数据，
 * 已存在的节点一律保留线上状态（可用性、速度、延迟、剔除记录都不动）。
 * 补过一次后写入 seedMergedAt，后续发布不再重复处理。
 * 这样既能用备份数据补齐节点清单，又不会覆盖线上累积的数据。
 */
function applySeedMerge() {
  try {
    const seedState = path.join(SEED_DIR, 'state.json');
    const liveState = path.join(DATA_DIR, 'state.json');
    if (!fs.existsSync(seedState) || !fs.existsSync(liveState)) return;

    const seed = JSON.parse(fs.readFileSync(seedState, 'utf8'));
    const mark = String(seed.seedForcedAt || '');
    if (!mark) return;

    const live = JSON.parse(fs.readFileSync(liveState, 'utf8'));
    if (String(live.seedMergedAt || '') === mark) return;

    const liveHosts = Array.isArray(live.hosts) ? live.hosts : [];
    const seedHosts = Array.isArray(seed.hosts) ? seed.hosts : [];
    const known = new Set(liveHosts.map((h) => String(h && (h.host || h.baseUrl))));

    const added = [];
    for (const h of seedHosts) {
      const key = String(h && (h.host || h.baseUrl));
      if (!key || known.has(key)) continue;
      known.add(key);
      added.push(h);
    }

    if (added.length) {
      const bak = liveState.replace(/\.json$/, `.before-merge-${Date.now()}.json`);
      fs.copyFileSync(liveState, bak);
      live.hosts = liveHosts.concat(added);
      live.seedMergedAt = mark;
      fs.writeFileSync(liveState, JSON.stringify(live, null, 2));
      console.log(
        `[datadir] 已从种子补入 ${added.length} 个新节点（线上 ${liveHosts.length} → ${live.hosts.length}），原文件备份为 ${path.basename(bak)}`,
      );
    } else {
      live.seedMergedAt = mark;
      fs.writeFileSync(liveState, JSON.stringify(live, null, 2));
      console.log('[datadir] 种子里没有需要补入的新节点');
    }
  } catch (e) {
    console.warn('[datadir] 种子补全失败:', e.message);
  }
}

seedIfNeeded();

module.exports = { DATA_DIR, SEED_DIR };
