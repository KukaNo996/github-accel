'use strict';

/**
 * 运行期数据目录
 *
 * 部署平台每次发布都会上传整个项目目录，若运行期数据写在项目内的 data/，
 * 发布会用本地旧快照覆盖线上累积数据（上报记录、节点状态全部回滚）。
 *
 * 因此：
 *   - 运行期数据只写入上传目录之外（默认系统临时目录）；
 *   - 首次启动优先用仓库内 backups/latest.json（最近一次线上快照）初始化，
 *     没有备份或备份损坏时再退回 seed/ 的干净基线；
 *   - 不读取本地调试用的 data/，本地测试数据不会影响线上。
 *
 * 覆盖方式：DATA_DIR=/path/to/dir（本地调试想复用 data/ 时可显式指定）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SEED_DIR = path.join(__dirname, '..', 'seed');
const BACKUP_FILE = path.join(__dirname, '..', 'backups', 'latest.json');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(os.tmpdir(), 'github-accel-data');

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

function seedIfNeeded() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const initialized = KEY_FILES.every((f) => fs.existsSync(path.join(DATA_DIR, f)));
    if (initialized) {
      applySeedMerge();
      return;
    }

    // 首次启动：优先线上快照，缺失的文件再用 seed 补齐（均不覆盖已有文件）
    const fromBackup = importBackupIfNeeded();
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
