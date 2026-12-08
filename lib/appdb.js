'use strict';

/**
 * 站点运行期数据读取
 *
 * 数据源清单固定取内置 catalog（原 SQLite 后台配置已随免登录改造移除）。
 * 保留 async 签名与返回结构，调用方无需调整。
 */

const catalog = require('./catalog');

/** 当前生效的数据源配置：直接使用内置清单 */
async function activeSources() {
  return catalog.CRAWL_SOURCES.map((s) => ({ ...s, fromConfig: false }));
}

module.exports = { activeSources };
