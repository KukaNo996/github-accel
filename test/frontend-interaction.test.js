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

function makePopup({ failWrite = false, failReplace = false } = {}) {
  const win = {
    opener: 'opener',
    writes: [],
    replaces: [],
    states: [],
    closed: false,
    close() {
      this.closed = true;
    },
  };
  win.history = {
    replaceState(state, title, url) {
      win.states.push(url);
    },
  };
  win.document = {
    open() {},
    write(html) {
      if (failWrite) throw new Error('write blocked');
      win.writes.push(html);
    },
    close() {},
  };
  win.location = {
    replace(url) {
      if (failReplace) throw new Error('navigation blocked');
      win.replaces.push(url);
    },
  };
  return win;
}

/**
 * 在最小 DOM/fetch/定时器桩中加载 public/app.js（剥离启动块），
 * 用于验证事件处理、请求去重与竞态保护的真实执行路径。
 */
function createApp(fetchImpl, options = {}) {
  const elements = new Map();
  const docListeners = {};
  const fetchCalls = [];
  const openCalls = [];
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
  for (const [selector, el] of Object.entries(options.elements || {})) elements.set(selector, el);

  const document = {
    visibilityState: 'visible',
    documentElement: {
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      style: {},
      getAttribute: (name) => (name === 'data-theme' ? options.theme || null : null),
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
    open(...args) {
      openCalls.push(args);
      return options.open ? options.open(...args) : null;
    },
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
  openStationLink,
  markCurrentSite,
};`;

  vm.runInContext(source, ctx, { filename: 'public/app.js' });

  return {
    api: ctx.__testApi,
    document,
    fetchCalls,
    openCalls,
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

test('点击站内加速链接同步写入加载过渡页并立即 replace 到绝对地址，不等预检', async () => {
  const guard = deferred();
  const fetchCalls = [];
  const win = makePopup();
  const app = createApp(
    (url) => {
      fetchCalls.push(url);
      if (url === '/api/proxy/guard') return guard.promise;
      return jsonResponse({ ok: true });
    },
    { open: () => win, theme: 'light' }
  );

  const pending = app.api.openStationLink('/proxy?u=https%3A%2F%2Fgithub.com%2Fjqlang%2Fjq');

  // 同步阶段：新窗口已打开、加载态已写入、目标导航已启动，绝不等 /api/proxy/guard
  assert.strictEqual(app.openCalls.length, 1, '点击后应同步打开新窗口');
  const [openedUrl, target, features] = app.openCalls[0];
  assert.strictEqual(openedUrl, '', '使用同源 about:blank 承载零请求加载态');
  assert.strictEqual(target, '_blank');
  assert.strictEqual(features, undefined, '需要保留窗口引用以在命中限流时关闭');
  assert.strictEqual(win.writes.length, 1, '必须同步写入加载动画文档');
  const html = win.writes[0];
  assert.match(html, /data-theme="light"/, '过渡页应继承站点主题');
  assert.match(html, /正在打开目标页面/);
  assert.match(html, /@keyframes spin/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
  assert.match(html, /Github Go加速导航/);
  assert.doesNotMatch(html, /jqlang/, '过渡页不拼接用户可控地址，避免注入');
  assert.strictEqual(win.opener, null, '新窗口必须立刻切断 opener');
  assert.strictEqual(win.replaces.length, 1, '写完后立刻 replace，不额外等待');
  assert.match(win.replaces[0], /^http:\/\/localhost\/proxy\?u=https%3A%2F%2Fgithub\.com%2Fjqlang%2Fjq&did=[a-f0-9]+$/);
  assert.deepStrictEqual(win.states, win.replaces, '地址栏应提前同步成目标地址');
  assert.strictEqual(win.closed, false);

  await tick();
  assert.ok(fetchCalls.includes('/api/proxy/guard'), '限流预检仍应并行发起');
  guard.resolve(jsonResponse({ ok: true, allowed: true, blocked: false }));
  await pending;
  assert.strictEqual(app.openCalls.length, 1, '预检放行后不应再次打开窗口');
  assert.strictEqual(win.replaces.length, 1, '预检放行后不应重复导航');
  assert.strictEqual(app.pendingTimers().length, 0, '导航完成后 opener 不残留计时器');
});

test('加载过渡页写入或导航失败时兜底直达目标地址', async () => {
  for (const fail of ['write', 'replace']) {
    const first = makePopup({ failWrite: fail === 'write', failReplace: fail === 'replace' });
    const fallback = makePopup();
    let calls = 0;
    const app = createApp(() => jsonResponse({ ok: true, allowed: true }), {
      open: () => (++calls === 1 ? first : fallback),
    });

    await app.api.openStationLink('/proxy?u=https%3A%2F%2Fgithub.com%2Fjqlang%2Fjq');

    assert.strictEqual(first.closed, true, `${fail} 失败时应关闭残窗`);
    assert.strictEqual(app.openCalls.length, 2, `${fail} 失败时应兜底直达`);
    assert.strictEqual(app.openCalls[1][1], '_blank');
    assert.strictEqual(app.openCalls[1][2], 'noopener');
    assert.match(app.openCalls[1][0], /^http:\/\/localhost\/proxy\?u=/);
    assert.strictEqual(fallback.opener, null);
  }
});

test('并行限流预检命中时关闭刚打开的窗口并弹出限流提示', async () => {
  const win = makePopup();
  const app = createApp(
    () =>
      jsonResponse({
        ok: true,
        allowed: false,
        blocked: true,
        code: 'DEVICE_BLOCKED',
        retryAfterSec: 30,
      }),
    { open: () => win }
  );
  const mask = app.getElement('#rateLimitMask');
  mask.hidden = true;

  await app.api.openStationLink('/proxy?u=https%3A%2F%2Fgithub.com%2Fjqlang%2Fjq');

  assert.strictEqual(app.openCalls.length, 1);
  assert.strictEqual(win.writes.length, 1);
  assert.match(win.replaces[0], /^http:\/\/localhost\/proxy\?u=/);
  assert.strictEqual(win.opener, null);
  assert.strictEqual(win.closed, true, '命中限流应关闭已打开的目标窗口');
  assert.strictEqual(mask.hidden, false, '命中限流应弹出提示');
});

test('预检自身返回 429 时同样关闭新窗口并触发限流提示', async () => {
  const win = makePopup();
  const app = createApp(() => jsonResponse({ ok: false, error: '请求过于频繁' }, 429), {
    open: () => win,
  });
  const mask = app.getElement('#rateLimitMask');
  mask.hidden = true;

  await app.api.openStationLink('/proxy?u=https%3A%2F%2Fgithub.com%2Fjqlang%2Fjq');

  assert.strictEqual(win.closed, true);
  assert.strictEqual(mask.hidden, false);
});

test('公开加速链接源码不再预开 about:blank 再等异步预检导航', () => {
  const source = fs.readFileSync(appPath, 'utf8');
  assert.doesNotMatch(source, /window\.open\(\s*['"]about:blank['"]/);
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

test('页脚静态提供主站与备用站入口，不依赖 JS 且新标签页安全打开', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const footer = html.slice(html.indexOf('<footer class="site-foot">'), html.indexOf('</footer>'));
  assert.match(footer, /class="sf-sites"[^>]*aria-label="站点入口"/);

  for (const [site, href, label] of [
    ['primary', 'https://github-accel.orkestr.run/', '主站'],
    ['backup', 'https://github-go.wispbyte.app/', '备用站'],
  ]) {
    const re = new RegExp(
      `<a class="sf-site-link" data-site="${site}" href="${href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"` +
        ` target="_blank" rel="noopener">${label}<span class="sf-site-current" hidden> · 当前</span></a>`
    );
    assert.match(footer, re, `${label}入口应为静态链接、新标签页打开并带 rel="noopener"`);
  }
  assert.doesNotMatch(footer, /onclick=/, '入口不应依赖内联脚本');
  assert.match(css, /\.sf-site-link\.is-current/, '当前站点应有轻量高亮样式');
  assert.match(css, /@media \(max-width: 640px\)/, '页脚应保留响应式布局');
});

test('按 location.hostname 仅标注当前所在站点，其他域名不误标', () => {
  const app = createApp(() => jsonResponse({ ok: true }));
  const makeSiteLink = (site) => {
    const badge = { hidden: true };
    const attrs = {};
    const classes = new Set();
    return {
      dataset: { site },
      badge,
      attrs,
      classList: {
        toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => { attrs[k] = v; },
      removeAttribute: (k) => { delete attrs[k]; },
      querySelector: (sel) => (sel === '.sf-site-current' ? badge : null),
    };
  };
  const primary = makeSiteLink('primary');
  const backup = makeSiteLink('backup');
  app.document.querySelectorAll = (sel) => (sel === '[data-site]' ? [primary, backup] : []);

  app.api.markCurrentSite('github-accel.orkestr.run');
  assert.strictEqual(primary.classList.contains('is-current'), true);
  assert.strictEqual(primary.badge.hidden, false);
  assert.strictEqual(primary.attrs['aria-current'], 'page');
  assert.strictEqual(backup.classList.contains('is-current'), false);
  assert.strictEqual(backup.badge.hidden, true);
  assert.strictEqual(backup.attrs['aria-current'], undefined);

  app.api.markCurrentSite('GITHUB-GO.WISPBYTE.APP');
  assert.strictEqual(primary.classList.contains('is-current'), false);
  assert.strictEqual(primary.badge.hidden, true);
  assert.strictEqual(primary.attrs['aria-current'], undefined);
  assert.strictEqual(backup.classList.contains('is-current'), true);
  assert.strictEqual(backup.badge.hidden, false);
  assert.strictEqual(backup.attrs['aria-current'], 'page');

  app.api.markCurrentSite('localhost');
  assert.strictEqual(primary.classList.contains('is-current'), false);
  assert.strictEqual(backup.classList.contains('is-current'), false);
  assert.strictEqual(primary.badge.hidden, true);
  assert.strictEqual(backup.badge.hidden, true);
});

const RANK_HREF = '/proxy?u=' + encodeURIComponent('https://github.com/jqlang/jq');

function makeRankAnchor(href = RANK_HREF) {
  const a = {
    getAttribute: (name) => (name === 'href' ? href : null),
    closest: (sel) => (sel === 'a.r-name, a.r-open' ? a : null),
  };
  return a;
}

function makeRankApp(fetchImpl, openImpl) {
  const rankList = {
    _listeners: {},
    addEventListener(type, fn) {
      (this._listeners[type] ||= []).push(fn);
    },
    emitClick(event = {}) {
      let prevented = false;
      const e = {
        button: 0,
        detail: 1,
        defaultPrevented: false,
        preventDefault() {
          prevented = true;
          e.defaultPrevented = true;
        },
        ...event,
      };
      for (const fn of this._listeners.click || []) fn(e);
      return { event: e, prevented };
    },
  };
  const app = createApp(fetchImpl || (() => jsonResponse({ ok: true, allowed: true })), {
    elements: { '#rankList': rankList },
    open: openImpl || (() => makePopup()),
    theme: 'light',
  });
  return { app, rankList };
}

test('热榜仓库名与打开按钮点击复用加载过渡，同步打开并直达 /proxy 目标', async () => {
  const guard = deferred();
  const win = makePopup();
  const { app, rankList } = makeRankApp(
    (url) => (url === '/api/proxy/guard' ? guard.promise : jsonResponse({ ok: true })),
    () => win
  );
  const anchor = makeRankAnchor();
  const nestedChild = { closest: (sel) => (sel === 'a.r-name, a.r-open' ? anchor : null) };

  const first = rankList.emitClick({ target: anchor });
  assert.strictEqual(first.prevented, true, '仓库名点击应拦截原生跳转以展示加载态');
  assert.strictEqual(app.openCalls.length, 1);
  assert.strictEqual(app.openCalls[0][0], '');
  assert.strictEqual(app.openCalls[0][1], '_blank');
  assert.strictEqual(win.writes.length, 1);
  assert.match(win.writes[0], /正在打开目标页面/);
  assert.match(win.writes[0], /data-theme="light"/);
  assert.match(win.writes[0], /prefers-reduced-motion:\s*reduce/);
  assert.match(win.replaces[0], /^http:\/\/localhost\/proxy\?u=https%3A%2F%2Fgithub\.com%2Fjqlang%2Fjq&did=[a-f0-9]+$/);
  assert.deepStrictEqual(win.states, win.replaces, '地址栏应提前同步为目标地址');
  assert.strictEqual(win.opener, null);

  // 「打开」按钮内嵌子节点点击同样命中
  const second = rankList.emitClick({ target: nestedChild });
  assert.strictEqual(second.prevented, true);
  assert.strictEqual(app.openCalls.length, 2);
  assert.strictEqual(win.writes.length, 2);
  assert.strictEqual(win.replaces.length, 2);
  assert.strictEqual(win.opener, null);

  await tick();
  guard.resolve(jsonResponse({ ok: true, allowed: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(win.closed, false, '预检放行后不应关闭窗口');
  assert.strictEqual(win.replaces.length, 2, '不应重复导航');
});

test('热榜键盘激活与左键等价，修饰键、中键与外链保留原生跳转', () => {
  const win = makePopup();
  const { app, rankList } = makeRankApp(() => jsonResponse({ ok: true, allowed: true }), () => win);
  const anchor = makeRankAnchor();
  const external = makeRankAnchor('https://github.com/jqlang/jq');

  // 键盘 Enter 在 <a> 上派发的 click：button=0、detail=0
  assert.strictEqual(rankList.emitClick({ target: anchor, button: 0, detail: 0 }).prevented, true);
  assert.strictEqual(win.replaces.length, 1);

  for (const mods of [
    { button: 1 },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
    { target: external },
    { target: { closest: () => null } },
    { target: anchor, defaultPrevented: true },
  ]) {
    const r = rankList.emitClick({ target: anchor, ...mods });
    assert.strictEqual(r.prevented, false, '修饰键/中键/外链不应被拦截');
  }
  assert.strictEqual(app.openCalls.length, 1, '原生跳转不应额外开窗口');
});

test('热榜条目命中限流时关闭新窗口并在原页弹出提示', async () => {
  const win = makePopup();
  const { app, rankList } = makeRankApp(
    () => jsonResponse({ ok: true, allowed: false, blocked: true, code: 'DEVICE_BLOCKED', retryAfterSec: 30 }),
    () => win
  );
  const mask = app.getElement('#rateLimitMask');
  mask.hidden = true;

  rankList.emitClick({ target: makeRankAnchor() });
  assert.strictEqual(win.writes.length, 1, '点击后先同步展示加载态');
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(win.closed, true, '命中限流应关闭新窗口');
  assert.strictEqual(mask.hidden, false, '命中限流应弹出提示');
  assert.strictEqual(app.openCalls.length, 1);
});
