'use strict';

/**
 * 仓库中文简介
 *
 * GitHub 的 description 字段只有一个，中文项目也常常写成英文。
 * 这里按优先级取「用户实际能看到的中文介绍」：
 *   1) description 本身就是中文 → 直接用
 *   2) 存在中文 README（README.zh-CN.md 等）→ 取其中第一段有实质内容的中文段落
 *   3) 只有 README.md 但正文是中文 → 同样取第一段中文
 * 取不到就返回 null，前端继续显示英文 description，不做机器翻译（避免编造）。
 *
 * 结果按仓库缓存 7 天，榜单每次重建时只补新增的仓库。
 */

const fs = require('fs');
const path = require('path');
const { request, pool } = require('./net');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(DATA_DIR, 'repo-intro.json');
const TTL = 7 * 24 * 60 * 60 * 1000;

// 常见中文 README 命名，按命中率排序
const ZH_NAMES = [
  'README-zh_CN.md',
  'README.zh-CN.md',
  'README_zh.md',
  'README.zh_CN.md',
  'README_zh-CN.md',
  'README.zh.md',
  'README-CN.md',
  'README_CN.md',
  'README.zh-Hans.md',
  'README.chinese.md',
  'README-ZH.md',
];

// 每个仓库最多发几次请求：README.md + 若干中文候选
const MAX_ATTEMPTS = 5;

const CJK_RE = /[\u4e00-\u9fa5]/g;

function cjkCount(s) {
  const m = String(s || '').match(CJK_RE);
  return m ? m.length : 0;
}

/** 是否算「中文简介」：中文占比足够，避免一句英文里夹两个汉字 */
function looksChinese(text) {
  const t = String(text || '').trim();
  if (t.length < 8) return false;
  const cjk = cjkCount(t);
  return cjk >= 8 && cjk / t.length >= 0.25;
}

/** 把 Markdown 压成纯文本段落数组 */
function paragraphs(md) {
  let s = String(md || '');

  s = s.replace(/^---[\s\S]*?\n---\s*\n/, ''); // frontmatter
  s = s.replace(/```[\s\S]*?```/g, '\n\n'); // 代码块
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<[^>]+>/g, ' '); // 内联 HTML
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '); // 图片
  s = s.replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, ' '); // 徽章
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接保留文字
  // 注意：这里只能用 [ \t] 而不是 \s —— \s 会把空行吃掉，导致段落被拼成一段
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, ''); // 标题符号
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, ''); // 引用
  s = s.replace(/^[ \t]*[-*+][ \t]+/gm, ''); // 列表符号
  s = s.replace(/[*_~`]/g, ''); // 强调符号
  s = s.replace(/\|/g, ' '); // 表格
  s = s.replace(/[ \t]+/g, ' ');

  return s
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);
}

/** 从 Markdown 里取第一段像样的中文介绍 */
function pickZhParagraph(md) {
  const ps = paragraphs(md);
  for (const p of ps) {
    if (!looksChinese(p)) continue;
    // 跳过导航、目录、许可证这类没有信息量的段落
    if (/^(目录|目錄|简介|說明|说明|安装|安裝|使用|贡献|貢獻|许可|許可|license|table of contents)\s*$/i.test(p)) continue;
    if (p.length < 12) continue;
    const clean = p.replace(/\s+/g, ' ').trim();
    if (clean.length <= 110) return clean;
    const cut = clean.slice(0, 110);
    const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('；'));
    return (stop > 40 ? cut.slice(0, stop + 1) : cut.trimEnd() + '…').trim();
  }
  return '';
}

/* ------------------------- 抓取 ------------------------- */

function loadCache() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

let cache = null;
let saveTimer = null;

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
    } catch {
      /* 落盘失败不影响展示 */
    }
  }, 1500);
}

function getCache() {
  if (!cache) cache = loadCache();
  return cache;
}

/**
 * 取 raw 文件：优先直连，直连不通就固定走镜像。
 * ctx.directDown 记住本次批量的网络状况，避免每个候选都先撞一次墙。
 */
async function fetchRaw(full, name, proxies, ctx) {
  const url = `https://raw.githubusercontent.com/${full}/HEAD/${name}`;
  const opts = { maxBytes: 300 * 1024, keepBody: 300 * 1024, timeoutMs: 10000 };

  if (!ctx || ctx.directDown !== true) {
    const direct = await request(url, opts);
    if (direct.ok && direct.body && direct.body.length > 40) return direct.body;
    // 404 说明直连本身是通的，只是没有这个文件
    if (direct.code && direct.code >= 400 && direct.code < 500) {
      if (ctx) ctx.directDown = false;
      return '';
    }
    if (ctx) ctx.directDown = true;
  }

  for (const p of proxies) {
    const r = await request(p + url, opts);
    if (r.ok && r.body && r.body.length > 40) return r.body;
  }
  return '';
}

/**
 * 给一条榜单条目补中文简介。
 * @returns {Promise<{text:string, source:string}|null>}
 */
async function resolveOne(item, proxies, ctx) {
  const full = item.fullName;
  if (!full) return null;

  // 1) description 本身就是中文
  if (looksChinese(item.description)) {
    return { text: item.description, source: 'description' };
  }

  // 2) 依次读 README：主 README 优先（中文项目常只写它），再看中文命名版本
  const names = ['README.md', ...ZH_NAMES].slice(0, MAX_ATTEMPTS);
  for (const name of names) {
    const md = await fetchRaw(full, name, proxies, ctx);
    if (!md) continue;
    const text = pickZhParagraph(md);
    if (text) return { text, source: name };
  }

  return null;
}

/**
 * 批量补中文简介（原地写入 item.introZh / item.introSource）。
 * 有缓存直接命中；缓存的「没有中文」也会被记住，避免反复请求。
 */
async function enrich(items, opts = {}) {
  const proxies = (opts.proxies || []).slice(0, 3);
  const ctx = { directDown: null };
  const budgetMs = opts.budgetMs || 40000;
  const started = Date.now();
  const c = getCache();

  const todo = [];
  for (const it of items) {
    const hit = c[it.fullName];
    if (hit && Date.now() - new Date(hit.at).getTime() < TTL) {
      if (hit.text) {
        it.introZh = hit.text;
        it.introSource = hit.source;
      }
      continue;
    }
    todo.push(it);
  }

  if (!todo.length) return { enriched: items.length, fetched: 0 };

  let fetched = 0;
  await pool(todo, 4, async (it) => {
    if (Date.now() - started > budgetMs) {
      // 超出预算就留给下一次构建，避免拖慢接口
      return;
    }
    let res = null;
    try {
      res = await resolveOne(it, proxies, ctx);
    } catch {
      res = null;
    }
    fetched += 1;
    if (res) {
      it.introZh = res.text;
      it.introSource = res.source;
    }
    c[it.fullName] = { text: res ? res.text : '', source: res ? res.source : '', at: new Date().toISOString() };
    saveSoon();
  });

  // 清理过期条目，避免文件无限增长
  const cutoff = Date.now() - TTL * 2;
  for (const [k, v] of Object.entries(c)) {
    if (!v || !v.at || new Date(v.at).getTime() < cutoff) delete c[k];
  }
  saveSoon();

  return { enriched: items.length - todo.length, fetched };
}

module.exports = { enrich, looksChinese, pickZhParagraph, paragraphs, cjkCount, CACHE_FILE };
