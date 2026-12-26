'use strict';

/**
 * AI 自动爬取链路回归测试：
 * - 候选筛选/失败候选冷却，避免失效域名长期占满候选名额挤掉新节点；
 * - GitHub 搜索接口的响应校验、镜像 403 与直连回退；
 * - 爬取结果入库时保留实测状态/类型并立即完整检测，确保新节点稳定进入展示列表；
 * - 爬取异常、全部来源失败、并发触发与唤醒补偿的可用性边界。
 */

const test = require('node:test');
const assert = require('node:assert');

const crawler = require('../lib/crawler');
const engine = require('../lib/engine');

const {
  extractStructured,
  distributeCandidates,
  verifyCandidates,
  discover,
  searchRepos,
  isLikelyMirrorHost,
} = crawler;

const NOW = Date.parse('2026-12-26T12:00:00.000Z');

function resetCrawlState(hosts = []) {
  engine.state.hosts = hosts;
  engine.state.events = [];
  engine.state.logs = [];
  engine.state.crawlLog = [];
  engine.state.progress = { running: false, done: 0, total: 0, phase: 'idle' };
  engine.state.crawl = {
    lastAt: null,
    lastAttemptAt: null,
    sources: [],
    lastAdded: 0,
    lastError: '',
    rejected: {},
  };
  engine.state.updatedAt = null;
  engine.state.round = 0;
}

function existingHost(host, source = 'seed') {
  return {
    host,
    name: host,
    baseUrl: `https://${host}/`,
    kind: 'download',
    source,
    status: 'ok',
    httpCode: 200,
    latencyMs: 100,
    speedBps: 500 * 1024,
    checks: 5,
    okChecks: 5,
    failStreak: 0,
    slowStreak: 0,
    webOk: false,
    lastCheckedAt: '2026-12-01T00:00:00.000Z',
    lastOkAt: '2026-12-01T00:00:00.000Z',
    removedAt: null,
    removedReason: '',
    lastQuarantineAt: null,
    lastManualRetestAt: null,
    detail: null,
  };
}

const FULL_FAST = {
  status: 'fast',
  reason: '',
  kind: 'download',
  fileOk: true,
  webOk: true,
  httpCode: 200,
  latencyMs: 88,
  speedBps: 2 * 1024 * 1024,
  detail: { rawOk: true, speedOk: true, pageOk: true },
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(fn, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
}

/* ------------------------- 解析与候选分配 ------------------------- */

test('结构化清单兼容字符串条目、hostname/domain 字段与大小写状态', () => {
  const body = JSON.stringify({
    mirrors: [
      'https://str.example.com/',
      { hostname: 'host.example.com', status: 'OK' },
      { domain: 'https://domain.example.com/path', status: 'ok' },
      { base: 'https://down.example.com/', status: 'down' },
      { base: 'https://down2.example.com/', status: 'OFFLINE' },
    ],
  });
  assert.deepEqual(extractStructured(body), ['str.example.com', 'host.example.com', 'domain.example.com']);
});

test('仓库搜索保留 github./gh./proxy. 等常见真实镜像命名', () => {
  assert.equal(isLikelyMirrorHost('github.tbap.top'), true);
  assert.equal(isLikelyMirrorHost('gh.07150721.xyz'), true);
  assert.equal(isLikelyMirrorHost('proxy.yaoyaoling.net'), true);
  assert.equal(isLikelyMirrorHost('ghproxy.felicity.land'), true);
  assert.equal(isLikelyMirrorHost('random-blog.example.org'), false);
});

test('失败候选在冷却期内不占名额，到期后也排在新候选之后', () => {
  const rejected = {
    'old-ghproxy.fail.example': { at: new Date(NOW - 60 * 60 * 1000).toISOString(), fails: 2 },
    'cooling.example.com': { at: new Date(NOW - 60 * 60 * 1000).toISOString(), fails: 1 },
  };
  const groups = [
    ['cooling.example.com', 'new.example.com', 'old-ghproxy.fail.example'],
  ];

  // cooling.example.com 仍在冷却期（12h），不应进入候选
  const picked = distributeCandidates(groups, 30, {
    rejected,
    now: NOW,
    rejectCooldownMs: 12 * 60 * 60 * 1000,
  });
  assert.ok(!picked.includes('cooling.example.com'));
  assert.ok(picked.includes('new.example.com'));

  // 冷却到期后，从未失败过的新候选必须排在旧失败候选之前
  const later = NOW + 13 * 60 * 60 * 1000;
  const expired = distributeCandidates(groups, 30, {
    rejected,
    now: later,
    rejectCooldownMs: 12 * 60 * 60 * 1000,
  });
  assert.equal(expired[0], 'new.example.com');
  assert.ok(expired.indexOf('cooling.example.com') > expired.indexOf('new.example.com'));
});

test('候选轮换不会长期重复实测同一批失效域名（超过名额时新候选仍能进入下一轮）', () => {
  const dead = Array.from({ length: 30 }, (_, i) => `dead${i}.ghproxy.example`);
  const fresh = ['github.real.example'];
  const first = distributeCandidates([[...dead, ...fresh]], 30, { now: NOW });
  assert.equal(first.length, 30);
  // 首轮未测到的新候选，在失效候选被记录失败后下一轮必须能进入候选池
  const rejected = Object.fromEntries(first.map((h) => [h, { at: new Date(NOW).toISOString(), fails: 1 }]));
  const second = distributeCandidates([[...dead, ...fresh]], 30, { rejected, now: NOW + 1000 });
  assert.ok(second.includes('github.real.example'));
});

/* ------------------------- verifyCandidates ------------------------- */

test('verifyCandidates 保留实测类型与可用状态，并按候选顺序返回', async () => {
  const candidates = ['web.example.com', 'dead.example.com', 'fast.example.com'];
  const results = await verifyCandidates(candidates, {
    concurrency: 2,
    check: async (host) => {
      if (host === 'web.example.com') return { ok: true, status: 'ok', kind: 'web', latencyMs: 120, httpCode: 200 };
      if (host === 'fast.example.com') return { ok: true, status: 'fast', kind: 'download', latencyMs: 60, httpCode: 200 };
      return { ok: false, status: 'down', latencyMs: 0, httpCode: 502, reason: '不可访问' };
    },
  });

  assert.deepEqual(results.map((r) => r.host), ['web.example.com', 'fast.example.com']);
  const web = results[0];
  assert.equal(web.kind, 'web');
  assert.equal(web.status, 'ok');
  assert.equal(web.webOk, true);
  assert.equal(web.checks, 1);
  assert.equal(web.okChecks, 1);
  assert.equal(web.latencyMs, 120);
  assert.equal(web.source, 'discovered');
  assert.ok(web.lastCheckedAt && web.lastOkAt);

  assert.equal(results[1].kind, 'download');
  assert.equal(results[1].status, 'fast');
});

/* ------------------------- searchRepos 可用性 ------------------------- */

test('searchRepos 镜像返回普通 403 时继续走直连，并能解析无拼接示例的清单', async () => {
  const calls = [];
  const request = async (url) => {
    calls.push(url);
    if (url.startsWith('https://gh-proxy.com/https://api.github.com/')) {
      return { ok: false, code: 403, body: 'Forbidden' }; // 镜像拒绝代理 API，不是 GitHub 限流
    }
    if (url.includes('api.github.com/search/repositories')) {
      return { ok: true, code: 200, body: JSON.stringify({ items: [{ full_name: 'owner/mirror-list' }] }) };
    }
    if (url.startsWith('https://gh-proxy.com/https://raw.githubusercontent.com/')) {
      return { ok: false, code: 502, body: '' };
    }
    if (url === 'https://raw.githubusercontent.com/owner/mirror-list/HEAD/README.md') {
      const body = `# List\n\n- https://github.tbap.top/\n- https://example-gh-proxy.org/\n\n${'x'.repeat(220)}`;
      return { ok: true, code: 200, body };
    }
    return { ok: false, code: 404, body: '' };
  };

  const res = await searchRepos(['https://gh-proxy.com/'], { request, budgetMs: 5000 });
  assert.equal(res.ok, true);
  assert.equal(res.repos, 1);
  assert.ok(res.hosts.includes('github.tbap.top'));
  assert.ok(calls.includes('https://api.github.com/search/repositories?q=ghproxy+in:name,description&sort=updated&order=desc&per_page=20'));
});

test('searchRepos 遇到无 items 的 JSON 不当作成功，且 GitHub 限流时停止后续查询', async () => {
  const calls = [];
  const res = await searchRepos(['https://mirror.example/'], {
    budgetMs: 5000,
    request: async (url) => {
      calls.push(url);
      if (url.includes('api.github.com/search/repositories')) {
        return { ok: true, code: 200, body: JSON.stringify({ message: 'API rate limit exceeded' }) };
      }
      return { ok: false, code: 500, body: '' };
    },
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.hosts, []);
  // 只尝试第一个查询的 前缀 + 直连 两个目标，未把错误 JSON 当作成功
  assert.equal(calls.filter((u) => u.includes('/search/repositories')).length, 2);

  const limitedCalls = [];
  const limited = await searchRepos(['https://mirror.example/'], {
    budgetMs: 5000,
    request: async (url) => {
      limitedCalls.push(url);
      if (url.startsWith('https://mirror.example/https://api.github.com/')) {
        return { ok: false, code: 403, body: 'Forbidden' };
      }
      return { ok: false, code: 403, body: JSON.stringify({ message: 'API rate limit exceeded for 1.2.3.4' }) };
    },
  });
  assert.equal(limited.rateLimited, true);
  assert.equal(limited.ok, false);
  assert.equal(limitedCalls.length, 2, 'GitHub 限流后不应继续消耗剩余查询');
});

/* ------------------------- discover 过滤与回退 ------------------------- */

test('discover 对 URL 源支持镜像回退、统一按大小写去重并过滤冷却中的失败候选', async () => {
  const requested = [];
  const sources = [
    { id: 'url-src', label: 'URL 源', url: 'https://direct.example/page', trust: 'list' },
    { id: 'structured', label: '结构化源', url: 'https://json.example/list.json', format: 'hiwiki' },
    { id: 'bad-src', label: '不可达源', url: 'https://bad.example/' },
  ];
  const request = async (url) => {
    requested.push(url);
    if (url === 'https://direct.example/page') return { ok: false, code: 502, body: '' };
    if (url === 'https://gh-proxy.com/https://direct.example/page') {
      return {
        ok: true,
        code: 200,
        body: `<a href="https://direct-mirror.example.com/https://github.com/a/b">x</a>${'x'.repeat(220)}`,
      };
    }
    if (url === 'https://json.example/list.json') {
      return {
        ok: true,
        code: 200,
        body: JSON.stringify({
          note: 'structured-mirror-list-fixture-padding-'.repeat(8),
          mirrors: ['https://str.example.com/', { base: 'https://str2.example.com/', status: 'OK' }],
        }),
      };
    }
    return { ok: false, code: 500, body: '' };
  };

  const known = new Set(['STR.EXAMPLE.COM']);
  const res = await discover(known, ['https://gh-proxy.com/'], {
    request,
    activeSources: sources,
    max: 30,
    now: NOW,
    rejectCooldownMs: 12 * 60 * 60 * 1000,
    rejected: { 'direct-mirror.example.com': { at: new Date(NOW - 60 * 1000).toISOString(), fails: 1 } },
  });

  assert.ok(requested.includes('https://gh-proxy.com/https://direct.example/page'), '直连失败后应尝试镜像回退');
  const urlSource = res.sources.find((s) => s.id === 'url-src');
  assert.equal(urlSource.ok, true);
  assert.equal(urlSource.found, 1);
  assert.equal(res.sources.find((s) => s.id === 'structured').ok, true);
  assert.equal(res.sources.find((s) => s.id === 'bad-src').ok, false);

  // 已知域名（大小写不敏感）被去重；冷却中的失败候选不进候选池
  assert.ok(!res.candidates.includes('str.example.com'));
  assert.ok(res.candidates.includes('str2.example.com'));
  assert.ok(!res.candidates.includes('direct-mirror.example.com'));
});

/* ------------------------- runCrawl 入站与可用性 ------------------------- */

test('runCrawl 将校验通过的新节点立刻入库并完整检测，保留状态且记录失败候选', async () => {
  resetCrawlState([existingHost('old.example.com', 'discovered')]);
  let saved = 0;
  let discoverOpts = null;

  const res = await engine.runCrawl({
    discover: async (known, proxies, opts) => {
      discoverOpts = opts;
      assert.equal(known.has('old.example.com'), true);
      return {
        candidates: ['new.example.com', 'dead.example.com'],
        sources: [{ id: 's1', label: '来源一', ok: true, found: 2 }],
      };
    },
    verify: (candidates) =>
      verifyCandidates(candidates, {
        check: async (host) =>
          host === 'new.example.com'
            ? { ok: true, status: 'ok', kind: 'download', latencyMs: 88, httpCode: 200 }
            : { ok: false, status: 'down', reason: '不可访问' },
      }),
    check: async (host) => {
      assert.equal(host, 'new.example.com');
      return FULL_FAST;
    },
    save: () => {
      saved += 1;
    },
  });

  assert.equal(res.started, true);
  assert.equal(res.added, 1);
  assert.ok(discoverOpts && discoverOpts.max >= 1 && discoverOpts.rejectCooldownMs > 0);

  const added = engine.state.hosts.find((h) => h.host === 'new.example.com');
  assert.ok(added, '新节点必须进入目录');
  assert.equal(added.source, 'discovered');
  assert.equal(added.status, 'fast', '入库后立刻跑完整检测，不应停留在 pending');
  assert.equal(added.checks, 2);
  assert.equal(added.okChecks, 2);
  assert.equal(added.speedBps, FULL_FAST.speedBps);
  assert.equal(added.kind, 'download');

  assert.equal(engine.state.hosts.some((h) => h.host === 'dead.example.com'), false);
  assert.equal(engine.state.crawl.lastAdded, 1);
  assert.equal(engine.state.crawl.lastError, '');
  assert.ok(engine.state.crawl.lastAt);
  assert.ok(engine.state.crawl.rejected['dead.example.com'], '未通过候选应记入失败冷却');
  assert.equal(engine.state.crawl.rejected['new.example.com'], undefined);

  assert.equal(engine.state.crawlLog[0].added, 1);
  assert.deepEqual(engine.state.crawlLog[0].hosts, ['new.example.com']);
  assert.ok(engine.state.events.some((e) => e.type === 'crawl'));
  assert.ok(saved >= 1);

  const snap = engine.snapshot();
  assert.equal(snap.crawl.running, false);
  assert.equal(snap.crawl.rejected, undefined, '内部失败候选表不暴露到 /api/state');
  assert.equal(snap.discovered[0].host, 'new.example.com', '最新收录节点应排在「AI 发现」列表最前');
});

test('完整检测异常时新节点仍以 quickCheck 确认的状态入库，不会丢失', async () => {
  resetCrawlState();
  const res = await engine.runCrawl({
    discover: async () => ({ candidates: ['web.example.com'], sources: [{ id: 's', label: '源', ok: true, found: 1 }] }),
    verify: (candidates) =>
      verifyCandidates(candidates, {
        check: async () => ({ ok: true, status: 'ok', kind: 'web', latencyMs: 55, httpCode: 200 }),
      }),
    check: async () => {
      throw new Error('网络抖动');
    },
    save: () => {},
  });

  assert.equal(res.added, 1);
  const h = engine.state.hosts.find((x) => x.host === 'web.example.com');
  assert.ok(h);
  assert.equal(h.status, 'ok');
  assert.equal(h.kind, 'web');
  assert.equal(h.webOk, true);
  assert.equal(h.checks, 1);
  assert.equal(h.okChecks, 1);
  assert.equal(h.latencyMs, 55);
});

test('爬取进行中重复触发返回 busy，异常后能恢复并记录 lastError', async () => {
  resetCrawlState();
  const gate = deferred();
  const first = engine.runCrawl({ discover: () => gate.promise, save: () => {} });
  const second = await engine.runCrawl({ discover: async () => ({ candidates: [], sources: [] }), save: () => {} });
  assert.equal(second.started, false);
  assert.equal(second.reason, 'busy');

  gate.resolve({ candidates: [], sources: [{ id: 's', label: '源', ok: false, found: 0 }] });
  const firstRes = await first;
  assert.equal(firstRes.started, true);
  assert.equal(engine.snapshot().crawl.running, false);
  assert.equal(engine.state.crawl.lastError, '所有抓取来源均不可用');
  assert.equal(engine.state.progress.phase, 'idle');

  resetCrawlState();
  const failed = await engine.runCrawl({
    discover: async () => {
      throw new Error('boom');
    },
    save: () => {},
  });
  assert.equal(failed.ok, false);
  assert.equal(engine.state.crawl.lastError, 'boom');
  assert.equal(engine.state.crawl.lastAt, null);
  assert.equal(engine.snapshot().crawl.running, false);
  assert.equal(engine.state.progress.phase, 'idle');

  // 异常后不锁死：下一轮能正常执行
  const recovered = await engine.runCrawl({
    discover: async () => ({ candidates: [], sources: [{ id: 's', label: '源', ok: true, found: 0 }] }),
    save: () => {},
  });
  assert.equal(recovered.started, true);
  assert.equal(engine.state.crawl.lastError, '');
});

test('decideCrawlWake：启动宽限/并发/新鲜/冷却/陈旧补偿判定', () => {
  const base = {
    now: NOW,
    running: false,
    staleMs: 60 * 60 * 1000,
    cooldownMs: 10 * 60 * 1000,
    uptimeSec: 60,
  };
  assert.equal(engine.decideCrawlWake({ ...base, uptimeSec: 5 }).reason, 'booting');
  assert.equal(engine.decideCrawlWake({ ...base, running: true, lastAt: null }).reason, 'busy');
  assert.equal(
    engine.decideCrawlWake({ ...base, lastAt: new Date(NOW - 10 * 60 * 1000).toISOString() }).reason,
    'fresh'
  );
  const stale = engine.decideCrawlWake({
    ...base,
    lastAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
  });
  assert.equal(stale.started, true);
  assert.equal(stale.reason, 'stale');
  assert.equal(
    engine.decideCrawlWake({
      ...base,
      lastAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
      lastAttemptAt: new Date(NOW - 60 * 1000).toISOString(),
    }).reason,
    'cooldown'
  );
  assert.equal(
    engine.decideCrawlWake({
      ...base,
      lastAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
      lastWakeAt: NOW - 60 * 1000,
    }).reason,
    'cooldown'
  );
});

test('manualCrawl 同一时刻只允许一轮并遵守手动冷却', async () => {
  resetCrawlState();
  const gate = deferred();
  const first = engine.manualCrawl({ discover: () => gate.promise, save: () => {} });
  assert.equal(first.started, true);
  assert.equal(engine.manualCrawl({}).reason, 'busy');

  gate.resolve({ candidates: [], sources: [{ id: 's', label: '源', ok: true, found: 0 }] });
  assert.equal(await waitFor(() => !engine.snapshot().crawl.running), true);

  const second = engine.manualCrawl({ discover: async () => ({ candidates: [], sources: [] }), save: () => {} });
  assert.equal(second.started, false);
  assert.equal(second.reason, 'cooldown');
  assert.ok(second.waitMs > 0);
});
