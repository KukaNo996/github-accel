'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appPath = path.join(__dirname, '..', 'public', 'app.js');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 在最小 DOM/fetch/定时器桩中加载 public/app.js（剥离启动块），
 * 用于验证事件处理、请求去重与竞态保护的真实执行路径。
 */
function createApp(fetchImpl) {
  const elements = new Map();
  const docListeners = {};
  const fetchCalls = [];
  let timers = [];
  let timerId = 0;

  function makeElement(selector) {
    const el = {
      selector,
      hidden: false,
      value: '',
      checked: true,
      disabled: false,
      textContent: '',
      className: '',
      innerHTMLWrites: 0,
      style: {},
      dataset: {},
      _listeners: {},
      addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
      },
      removeEventListener() {},
      querySelector() {
        return makeElement(selector + ' > child');
      },
      querySelectorAll() {
        return [];
      },
      setAttribute() {},
      getAttribute() {
        return null;
      },
      removeAttribute() {},
      classList: (() => {
        const classes = new Set();
        return {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, force) => {
            const on = force === undefined ? !classes.has(c) : !!force;
            if (on) classes.add(c);
            else classes.delete(c);
            return on;
          },
          contains: (c) => classes.has(c),
        };
      })(),
      setAttribute(name, value) {
        this.attrs[name] = String(value);
      },
      attrs: {},
      closest() {
        return null;
      },
      scrollIntoView() {},
      focus() {},
      click() {},
      appendChild() {},
      remove() {},
    };
    let html = '';
    Object.defineProperty(el, 'innerHTML', {
      get: () => html,
      set: (v) => {
        html = String(v);
        el.innerHTMLWrites++;
      },
    });
    return el;
  }

  function getElement(selector) {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  }

  const document = {
    visibilityState: 'visible',
    documentElement: {
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      style: {},
    },
    body: makeElement('body'),
    querySelector(selector) {
      return getElement(selector);
    },
    querySelectorAll() {
      return [];
    },
    getElementById(id) {
      return getElement('#' + id);
    },
    createElement() {
      return makeElement('created');
    },
    addEventListener(type, fn) {
      (docListeners[type] ||= []).push(fn);
    },
  };

  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  };

  const ctx = {
    console,
    document,
    localStorage: storage(),
    sessionStorage: storage(),
    location: { origin: 'http://localhost', href: 'http://localhost/', pathname: '/', search: '' },
    navigator: { clipboard: { writeText: async () => {} }, userAgent: 'test' },
    AbortController,
    URL,
    URLSearchParams,
    Headers,
    setTimeout(fn, ms) {
      timers.push({ id: ++timerId, fn, ms });
      return timerId;
    },
    clearTimeout(id) {
      timers = timers.filter((t) => t.id !== id);
    },
    setInterval() {
      return ++timerId;
    },
    clearInterval() {},
    requestAnimationFrame(fn) {
      return setTimeout(fn, 16);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
    fetch(url, opts = {}) {
      fetchCalls.push({ url: String(url), opts });
      return Promise.resolve().then(() => fetchImpl(String(url), opts));
    },
    toast() {},
  };
  ctx.window = {
    scrollTo() {},
    open() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    navigator: ctx.navigator,
    location: ctx.location,
    localStorage: ctx.localStorage,
    setTimeout: ctx.setTimeout,
    clearTimeout: ctx.clearTimeout,
    fetch: ctx.fetch,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const fullSource = fs.readFileSync(appPath, 'utf8');
  const visibilityPart = fullSource.slice(fullSource.indexOf('// 页面重新可见时立即刷新'));
  const source =
    fullSource.split('/* ================= 启动 ================= */')[0] +
    '\n' +
    visibilityPart +
    `
;globalThis.__testApi = {
  S,
  get rankTab() { return rankTab; },
  set rankTab(v) { rankTab = v; },
  get rankPage() { return rankPage; },
  loadState,
  loadRank,
  switchView,
};`;

  vm.runInContext(source, ctx, { filename: 'public/app.js' });

  return {
    api: ctx.__testApi,
    document,
    fetchCalls,
    getElement,
    emit(selector, type, event = {}) {
      const el = getElement(selector);
      for (const fn of el._listeners[type] || []) fn(event);
    },
    emitDocument(type) {
      for (const fn of docListeners[type] || []) fn();
    },
    pendingTimers(ms) {
      return timers.filter((t) => ms == null || t.ms === ms);
    },
    runTimers(ms) {
      const due = timers.filter((t) => ms == null || t.ms === ms);
      timers = timers.filter((t) => !due.includes(t));
      for (const t of due) t.fn();
    },
  };
}

test('状态轮询会避开隐藏页面并复用进行中的请求', async () => {
  let stateDeferred = deferred();
  let stateCalls = 0;
  const app = createApp((url) => {
    if (url === '/api/state') {
      stateCalls++;
      return stateDeferred.promise;
    }
    return jsonResponse({ ok: true });
  });

  app.document.visibilityState = 'hidden';
  await app.api.loadState(true);
  assert.strictEqual(stateCalls, 0);

  app.document.visibilityState = 'visible';
  const first = app.api.loadState(true);
  const second = app.api.loadState(true);
  await tick();
  assert.strictEqual(stateCalls, 1, '并发轮询应共享同一个进行中的请求');

  stateDeferred.resolve(jsonResponse({}, 401));
  await Promise.all([first, second]);
  assert.strictEqual(stateCalls, 1);
});

test('监控页切回前台会立即刷新监控数据，且仍遵守自动刷新开关', async () => {
  const calls = [];
  const app = createApp((url) => {
    calls.push(url);
    if (url.startsWith('/api/proxy/')) return jsonResponse({});
    return jsonResponse({}, 401);
  });

  app.api.switchView('monitor');
  await tick();
  const initialMonitorCalls = calls.filter((u) => u.startsWith('/api/proxy/')).length;
  assert.strictEqual(initialMonitorCalls, 3);

  calls.length = 0;
  app.document.visibilityState = 'visible';
  app.emitDocument('visibilitychange');
  await tick();
  assert.ok(calls.includes('/api/state'), '恢复可见时应刷新站点状态');
  assert.strictEqual(
    calls.filter((u) => u.startsWith('/api/proxy/')).length,
    3,
    '恢复可见时应立即补一次监控刷新'
  );

  calls.length = 0;
  app.getElement('#monAuto').checked = false;
  app.emitDocument('visibilitychange');
  await tick();
  assert.strictEqual(
    calls.filter((u) => u.startsWith('/api/proxy/')).length,
    0,
    '关闭自动刷新后切回前台不应强制刷新监控'
  );
});

test('服务状态页重复点击当前导航仍会手动刷新', async () => {
  let statusCalls = 0;
  const app = createApp((url) => {
    if (url.startsWith('/api/status')) statusCalls++;
    return jsonResponse({ ok: false });
  });

  app.api.switchView('status');
  await tick();
  app.api.switchView('status');
  await tick();
  assert.strictEqual(statusCalls, 2);
});

test('镜像搜索防抖期间点击排序会立即渲染并取消重复渲染', () => {
  const app = createApp(() => jsonResponse({ ok: true }));
  app.api.S.data = { hosts: [] };

  app.emit('#searchInput', 'input', { target: { value: '  Foo ' } });
  assert.strictEqual(app.api.S.query, 'foo', '关键词应立即同步，筛选不会用到旧值');
  const before = app.getElement('#mirrorList').innerHTMLWrites;
  assert.strictEqual(app.pendingTimers(120).length, 1);
  assert.strictEqual(app.getElement('#mirrorList').innerHTMLWrites, before, '输入时不应立即整表重绘');

  app.emit('#sortBtn', 'click');
  assert.strictEqual(app.pendingTimers(120).length, 0, '点击排序后应取消待执行的搜索渲染定时器');
  assert.ok(app.getElement('#mirrorList').innerHTMLWrites > before, '点击排序应立即渲染');

  app.emit('#searchInput', 'input', { target: { value: 'bar' } });
  const writesAfterInput = app.getElement('#mirrorList').innerHTMLWrites;
  app.runTimers(120);
  assert.ok(app.getElement('#mirrorList').innerHTMLWrites > writesAfterInput, '停止输入后应触发一次渲染');
});

test('Releases 防抖只在新仓库解析成功时请求，避免重复拉取与提示闪烁', async () => {
  const releaseCalls = [];
  const app = createApp((url) => {
    if (url.startsWith('/api/releases')) {
      releaseCalls.push(url);
      return jsonResponse({ ok: true, items: [] });
    }
    return jsonResponse({}, 401);
  });

  app.emit('#relSwitch', 'click');
  await tick();
  assert.strictEqual(releaseCalls.length, 0, '空输入时不应发起 Releases 请求');

  const input = app.getElement('#linkInput');
  input.value = 'https://github.com/jqlang/jq';
  app.emit('#linkInput', 'input');
  assert.strictEqual(app.pendingTimers(350).length, 1);
  assert.strictEqual(releaseCalls.length, 0, '输入阶段仍应等待防抖');
  app.runTimers(350);
  await tick();
  assert.strictEqual(releaseCalls.length, 1);
  assert.match(releaseCalls[0], /repo=jqlang%2Fjq/);

  // 同一仓库补充分支/路径不应重复拉取
  input.value = 'https://github.com/jqlang/jq/tree/master';
  app.emit('#linkInput', 'input');
  app.runTimers(350);
  await tick();
  assert.strictEqual(releaseCalls.length, 1);

  // 输入未解析完整时，不覆盖已有列表
  const writes = app.getElement('#relList').innerHTMLWrites;
  input.value = 'https://github.com/';
  app.emit('#linkInput', 'input');
  app.runTimers(350);
  await tick();
  assert.strictEqual(releaseCalls.length, 1);
  assert.strictEqual(app.getElement('#relList').innerHTMLWrites, writes);

  // 切换到新仓库才重新请求
  input.value = 'https://github.com/jqlang/jq2';
  app.emit('#linkInput', 'input');
  app.runTimers(350);
  await tick();
  assert.strictEqual(releaseCalls.length, 2);
  assert.match(releaseCalls[1], /repo=jqlang%2Fjq2/);
});

test('榜单切页会中止旧请求，迟到响应不会覆盖当前页', async () => {
  const pending = [];
  const app = createApp((url) => {
    if (url.startsWith('/api/trending')) {
      const d = deferred();
      pending.push({ url, d });
      return d.promise;
    }
    return jsonResponse({ ok: true });
  });

  const api = app.api;
  const p1 = api.loadRank('week', 1);
  await tick();
  assert.strictEqual(pending.length, 1);

  // 首次加载尚未完成时重新进入榜单视图，不应再发一次相同请求
  api.switchView('rank');
  await tick();
  assert.strictEqual(pending.length, 1, '相同 tab/page 加载中应跳过重复请求');

  // 切换 tab 会中止旧请求并发出新请求
  api.rankTab = 'all';
  const p2 = api.loadRank('all', 1);
  await tick();
  assert.strictEqual(pending.length, 2);
  assert.strictEqual(app.fetchCalls[0].opts.signal.aborted, true, '旧请求应被 abort');

  // 首个请求按 AbortError 结束，不应写入错误态
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  pending[0].d.reject(abortErr);
  await p1;
  assert.doesNotMatch(app.getElement('#rankList').innerHTML, /网络异常/);

  pending[1].d.resolve(
    jsonResponse({
      ok: true,
      data: { at: new Date().toISOString(), items: [{ rank: 1, fullName: 'a/all-repo', stars: 1, owner: 'a' }] },
      page: 1,
      pageSize: 10,
      total: 1,
      totalPages: 1,
      hasPrev: false,
      hasMore: false,
    })
  );
  await p2;
  assert.match(app.getElement('#rankList').innerHTML, /a\/all-repo/);

  // 尚未发新请求但 tab 已切换时，迟到的响应也不得渲染
  const d = deferred();
  let calls = 0;
  const app2 = createApp(() => {
    calls++;
    return d.promise;
  });
  const stale = app2.api.loadRank('week', 1);
  await tick();
  app2.api.rankTab = 'all';
  d.resolve(
    jsonResponse({
      ok: true,
      data: { at: new Date().toISOString(), items: [{ rank: 1, fullName: 'a/stale-repo', stars: 1, owner: 'a' }] },
      page: 1,
      pageSize: 10,
      total: 1,
      totalPages: 1,
      hasPrev: false,
      hasMore: false,
    })
  );
  await stale;
  assert.strictEqual(calls, 1);
  assert.doesNotMatch(app2.getElement('#rankList').innerHTML, /a\/stale-repo/);
});

test('镜像检测反馈不再使用全站横扫加载条', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.doesNotMatch(html, /topbar-progress|id="progressBar"/, '顶栏不应挂载全站进度条');
  assert.doesNotMatch(css, /topbar-progress|@keyframes slide\b/, '样式不应保留全站横扫动画');
  assert.match(html, /id="heroProgress"[^>]*role="progressbar"/, '检测区内应提供可访问的局部进度');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, '应保留减少动效兼容');
});

test('检测进行中只在 hero 内展示局部进度，结束后收起', async () => {
  const state = {
    stats: { active: 1, healthy: 1, total: 1, avgSpeedBps: 0, avgLatencyMs: 0, fast: 0, removed: 0 },
    hosts: [],
    progress: { running: true, done: 2, total: 5, phase: 'sharding' },
  };
  const app = createApp((url) => (url === '/api/state' ? jsonResponse(state) : jsonResponse({ ok: true })));

  await app.api.loadState(true);
  const progress = app.getElement('#heroProgress');
  assert.strictEqual(progress.hidden, false);
  assert.strictEqual(progress.attrs['aria-valuenow'], '40');
  assert.strictEqual(app.getElement('#heroProgressFill').style.width, '40%');
  assert.match(app.getElement('#heroSub').textContent, /正在检测 2\/5/);
  assert.match(app.getElement('#liveLabel').innerHTML, /检测中…/);
  assert.strictEqual(app.getElement('#refreshBtn').classList.contains('spinning'), true);

  // 总数未知时保持局部进度收起，避免出现 NaN 或虚假进度
  state.progress = { running: true, done: 0, total: 0, phase: 'sharding' };
  await app.api.loadState(true);
  assert.strictEqual(progress.hidden, true);
  assert.strictEqual(app.getElement('#heroProgressFill').style.width, '0%');

  state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
  await app.api.loadState(true);
  assert.strictEqual(progress.hidden, true);
  assert.strictEqual(progress.attrs['aria-valuenow'], '0');
  assert.strictEqual(app.getElement('#heroProgressFill').style.width, '0%');
  assert.match(app.getElement('#heroSub').textContent, /通过实测校验/);
  assert.match(app.getElement('#liveLabel').innerHTML, /镜像实时监测/);
  assert.strictEqual(app.getElement('#refreshBtn').classList.contains('spinning'), false);
});
