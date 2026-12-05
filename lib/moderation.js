'use strict';

/**
 * 内容审核：热榜条目与代理目标的屏蔽规则
 *
 * 设计原则：
 *  1. 只做「命中即拦截」，不改变其余数据的正常流转；
 *  2. 词表外置在项目根的 moderation.json，运营方可随时增删改，无需改代码；
 *  3. 英文按词边界匹配，中文按包含匹配，避免 test 命中 latest 这类误伤；
 *  4. 精确仓库全名可用 blocklist / allowlist 覆盖关键词判断；
 *  5. 涉政类目不内置任何具体词条（各地法规差异较大），由运营方在
 *     moderation.json 的 political 数组中自行维护，或通过环境变量
 *     MODERATION_EXTRA_TERMS 注入（逗号分隔，归入 political 类别）。
 */

const fs = require('fs');
const path = require('path');

const RULE_FILE = path.join(__dirname, '..', 'moderation.json');
const CACHE_MS = 60_000;

const DEFAULT_RULES = {
  version: 1,
  note: 'categories 内为关键词；英文按词边界、中文按包含匹配。political 由运营方按当地法规补充。',
  categories: {
    adult: ['porn', 'nsfw', 'hentai', 'onlyfans', 'xxx', 'sex', '色情', '成人内容', '裸照'],
    gambling: ['casino', 'gambling', 'betting', 'lottery', '赌博', '博彩', '押注'],
    drugs: ['cocaine', 'heroin', 'methamphetamine', 'fentanyl', '毒品', '冰毒', '大麻交易'],
    violence: ['terrorist', 'terrorism', 'massacre', 'gore', '暴恐', '恐怖袭击', '血腥'],
    illegal: ['keygen', 'cracked', 'warez', 'piracy', '盗版', '破解补丁', '违禁品'],
    privacy: ['doxxing', 'doxx', 'stalkerware', '人肉搜索', '隐私泄露'],
    political: [],
  },
  blocklist: [],
  allowlist: [],
};

let cache = { at: 0, rules: DEFAULT_RULES };

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRules(raw) {
  const out = { ...DEFAULT_RULES, ...(raw && typeof raw === 'object' ? raw : {}) };
  out.categories = { ...DEFAULT_RULES.categories, ...(out.categories || {}) };

  // 环境变量追加的条目统一归入 political 类别，便于运营侧集中维护
  const extra = String(process.env.MODERATION_EXTRA_TERMS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.length) out.categories.political = [...(out.categories.political || []), ...extra];

  for (const key of Object.keys(out.categories)) {
    if (!Array.isArray(out.categories[key])) out.categories[key] = [];
  }
  out.blocklist = Array.isArray(out.blocklist) ? out.blocklist.filter(Boolean) : [];
  out.allowlist = Array.isArray(out.allowlist) ? out.allowlist.filter(Boolean) : [];
  return out;
}

function loadRules() {
  const now = Date.now();
  if (now - cache.at < CACHE_MS) return cache.rules;

  let rules = DEFAULT_RULES;
  try {
    if (fs.existsSync(RULE_FILE)) {
      rules = normalizeRules(JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')));
    } else {
      rules = normalizeRules(DEFAULT_RULES);
    }
  } catch (e) {
    console.warn('[moderation] 规则文件解析失败，回退内置规则:', e && e.message);
    rules = normalizeRules(DEFAULT_RULES);
  }
  cache = { at: now, rules };
  return rules;
}

/**
 * 审核一组文本字段。
 * @param {{fullName?:string, name?:string, owner?:string, description?:string, topics?:string[], url?:string}} input
 * @returns {{blocked:boolean, category?:string, matched?:string, reason?:string}}
 */
function inspect(input) {
  const rules = loadRules();
  const fullName = String((input && input.fullName) || '').toLowerCase();

  if (fullName && rules.allowlist.some((x) => String(x).toLowerCase() === fullName)) return { blocked: false };
  if (fullName && rules.blocklist.some((x) => String(x).toLowerCase() === fullName)) {
    return { blocked: true, category: 'manual', reason: '该仓库已被人工屏蔽' };
  }

  const haystack = [
    fullName,
    input && input.name ? input.name : '',
    input && input.owner ? input.owner : '',
    input && input.description ? input.description : '',
    Array.isArray(input && input.topics) ? input.topics.join(' ') : '',
    input && input.url ? input.url : '',
  ]
    .join(' \n ')
    .toLowerCase();

  if (!haystack.trim()) return { blocked: false };

  for (const category of Object.keys(rules.categories)) {
    for (const raw of rules.categories[category]) {
      const term = String(raw || '').trim().toLowerCase();
      if (!term) continue;

      const asciiWord = /^[a-z0-9][a-z0-9 ._-]*$/i.test(term);
      if (asciiWord) {
        const re = new RegExp('(^|[^a-z0-9])' + escapeRe(term) + '([^a-z0-9]|$)', 'i');
        if (re.test(haystack)) {
          return { blocked: true, category, matched: term, reason: `命中「${category}」类关键词` };
        }
      } else if (haystack.indexOf(term) >= 0) {
        return { blocked: true, category, matched: term, reason: `命中「${category}」类关键词` };
      }
    }
  }

  return { blocked: false };
}

/** 便捷判定：仓库对象（热榜条目 / 仓库元信息）是否应屏蔽 */
function repoBlocked(repo) {
  if (!repo) return false;
  const result = inspect({
    fullName: repo.fullName || repo.full_name,
    name: repo.name,
    owner: repo.owner && (repo.owner.login || repo.owner),
    description: repo.description,
    topics: repo.topics,
    url: repo.url || repo.html_url,
  });
  return result.blocked === true;
}

module.exports = { inspect, repoBlocked, loadRules, RULE_FILE };
