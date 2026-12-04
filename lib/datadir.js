'use strict';

/**
 * 运行期数据目录
 *
 * 部署平台每次发布都会上传整个项目目录，若运行期数据写在项目内的 data/，
 * 发布会用本地旧快照覆盖线上累积数据（上报记录、节点状态全部回滚）。
 *
 * 因此：
 *   - 运行期数据只写入上传目录之外（默认系统临时目录）；
 *   - 首次启动的初始目录来自 seed/（随仓库提交的干净基线），
 *     不会读取本地调试用的 data/，本地测试数据因此不会影响线上。
 *
 * 覆盖方式：DATA_DIR=/path/to/dir（本地调试想复用 data/ 时可显式指定）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SEED_DIR = path.join(__dirname, '..', 'seed');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(os.tmpdir(), 'github-accel-data');

/** 关键文件：只要缺其一就视为未初始化，需要导入种子 */
const KEY_FILES = ['state.json', 'reports.json'];

function seedIfNeeded() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const initialized = KEY_FILES.every((f) => fs.existsSync(path.join(DATA_DIR, f)));
    if (initialized) return;
    if (!fs.existsSync(SEED_DIR)) return;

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
    console.log(`[datadir] 已从种子初始化 ${DATA_DIR}`);
  } catch (e) {
    console.warn('[datadir] 初始化失败:', e.message);
  }
}

seedIfNeeded();

module.exports = { DATA_DIR, SEED_DIR };
