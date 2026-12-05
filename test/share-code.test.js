'use strict';

/**
 * 分享码透传：站内链接与接口请求必须携带 sharecode，
 * 否则平台网关会返回 403「链接不完整」。
 * 这里直接抽取 public/app.js 顶部的实现，在最小 DOM 桩上断言。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const CUT = SRC.indexOf('/* ================= 工具');
const BLOCK = SRC.slice(0, CUT);

function load(search) {
  const anchors = [];
  const sandbox = {
    location: { search, origin: 'https://github-accel.app.workbuddy.host' },
    document: {
      querySelectorAll: () => anchors,
      addEventListener: () => {},
      body: {},
    },
    window: {},
    URL,
    URLSearchParams,
    Request: function Request() {},
    MutationObserver: function MutationObserver() {
      this.observe = () => {};
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(BLOCK, sandbox);
  return { sandbox, anchors };
}

test('站内接口自动补上分享码', () => {
  const { sandbox } = load('?sharecode=TEST123');
  assert.equal(sandbox.withShare('/api/proxy/stats'), '/api/proxy/stats?sharecode=TEST123');
});

test('保留原有查询参数', () => {
  const { sandbox } = load('?sharecode=TEST123');
  assert.equal(
    sandbox.withShare('/api/proxy/logs?limit=50'),
    '/api/proxy/logs?limit=50&sharecode=TEST123'
  );
});

test('已带分享码不重复追加', () => {
  const { sandbox } = load('?sharecode=TEST123');
  assert.equal(sandbox.withShare('/x?sharecode=KEEP'), '/x?sharecode=KEEP');
});

test('外站链接保持不变', () => {
  const { sandbox } = load('?sharecode=TEST123');
  assert.equal(sandbox.withShare('https://github.com/a/b'), 'https://github.com/a/b');
});

test('无分享码时原样返回', () => {
  const { sandbox } = load('');
  assert.equal(sandbox.withShare('/api/proxy/stats'), '/api/proxy/stats');
});

test('锚点位置保持正确', () => {
  const { sandbox } = load('?sharecode=TEST123');
  assert.equal(sandbox.withShare('/doc#faq'), '/doc?sharecode=TEST123#faq');
});

test('无分享码时不改写静态锚点', () => {
  const { anchors } = load('');
  assert.equal(anchors.length, 0);
});

test('前端不再硬编码 /p 路径，统一走 /proxy', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const hits = src.match(/['"`]\/p\?/g) || [];
  assert.equal(hits.length, 0, `发现 ${hits.length} 处硬编码 /p?，应改用 proxyGuidePath()`);
});

test('speedText 返回字符串，调用处不得取 .v / .u', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const misuse = src.match(/speedText\([^)]*\)\s*\.\s*[vu]\b/g) || [];
  assert.equal(misuse.length, 0, `发现 ${misuse.length} 处把 speedText() 当对象使用：${misuse.join(', ')}`);
  assert.ok(
    src.includes('parts.push(speedText(h.speedBps))'),
    '健康矩阵提示行应直接推送 speedText() 的字符串结果'
  );
});

test('统一代理地址只展示入口，不拼接 u=', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(src.includes('proxyGuideUrlBase'), '应通过 proxyGuideUrlBase() 生成入口地址');
  assert.ok(!src.includes('sampleTarget'), '地址展示不应再拼接示例目标');
});
