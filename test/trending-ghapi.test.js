'use strict';

/**
 * 热榜 GitHub 搜索接口抓取（ghApi）回归测试。
 *
 * 背景：生产环境出口 IP 被匿名限流（直连 403），旧逻辑只尝试 1 个最快镜像，
 * 该镜像不代理 api.github.com 返回 404，导致高星总榜每天回退旧缓存并标 stale。
 * 这里用注入的假 request / 假 hosts 覆盖：
 *   - 直连成功直接用；
 *   - 直连限流后依次尝试多个镜像，最快镜像 404/非 JSON 时短路并继续下一个；
 *   - 失败过的镜像在后续调用（翻页、其他榜单）被跳过，成功镜像优先复用；
 *   - 镜像请求绝不携带 GITHUB_TOKEN；
 *   - 全部失败时的错误信息给出令牌配置提示。
 */

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gha-trending-ghapi-'));
process.env.DATA_DIR = TMP_DIR;

const trending = require('../lib/trending');
const { ghApi, isApiSearchPayload, buildMirrorCandidates, resetGhApiMirrorState } = trending;

const SEARCH_PATH = '/search/repositories?q=stars:%3E10000&sort=stars&order=desc&per_page=100&page=1';
const PAYLOAD = { total_count: 2, incomplete_results: false, items: [{ full_name: 'a/b' }, { full_name: 'c/d' }] };

const jsonRes = (obj, code = 200) => ({
  ok: code >= 200 && code < 400,
  code,
  body: JSON.stringify(obj),
  totalMs: 10,
});
const textRes = (body, code = 200) => ({ ok: code >= 200 && code < 400, code, body, totalMs: 10 });
const errRes = (error) => ({ ok: false, code: 0, error, body: '', totalMs: 10 });

function fakeRequest(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts);
  };
  fn.calls = calls;
  return fn;
}

const host = (name, speedBps, status = 'fast') => ({
  host: name,
  baseUrl: `https://${name}/`,
  status,
  speedBps,
});

beforeEach(() => {
  resetGhApiMirrorState();
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
});

after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响测试结果 */
  }
});

test('直连成功时直接返回，不再请求镜像，且带上令牌', async () => {
  process.env.GITHUB_TOKEN = 'test-token-value';
  const req = fakeRequest(() => jsonRes(PAYLOAD));
  const hosts = [host('m1.example', 1000)];
  const j = await ghApi(SEARCH_PATH, { request: req, hosts });
  assert.equal(j.items.length, 2);
  assert.equal(req.calls.length, 1);
  assert.equal(req.calls[0].url, 'https://api.github.com' + SEARCH_PATH);
  assert.equal(req.calls[0].opts.headers.Authorization, 'Bearer test-token-value');
});

test('直连限流后依次尝试多个镜像：404 镜像短路，下一个镜像成功，且镜像不带令牌', async () => {
  process.env.GITHUB_TOKEN = 'secret-should-not-leak';
  resetGhApiMirrorState();
  const req = fakeRequest((url) => {
    if (url.startsWith('https://api.github.com/')) {
      return jsonRes({ message: 'API rate limit exceeded for 1.2.3.4.' }, 403);
    }
    if (url.startsWith('https://fast404.example/')) return textRes('Not Found', 404);
    if (url.startsWith('https://good.example/')) return jsonRes(PAYLOAD);
    return textRes('unexpected', 500);
  });
  const hosts = [
    host('fast404.example', 9000),
    host('good.example', 100),
    host('after-good.example', 1),
  ];

  const j = await ghApi(SEARCH_PATH, { request: req, hosts });
  assert.equal(j.items.length, 2);
  assert.equal(req.calls.length, 3, '直连失败 → 最快镜像 404 → 下一个镜像成功并停止，不再试后续镜像');
  assert.ok(!req.calls.some((c) => c.url.includes('after-good.example')), '拿到结果后必须停止继续尝试');
  assert.match(req.calls[1].url, /^https:\/\/fast404\.example\/https:\/\/api\.github\.com\/search\//);
  assert.match(req.calls[2].url, /^https:\/\/good\.example\/https:\/\/api\.github\.com\/search\//);
  for (const c of req.calls.slice(1)) {
    assert.equal(c.opts.headers.Authorization, undefined, '镜像不得收到 GITHUB_TOKEN');
  }
});

test('已确认不支持的镜像在后续调用被跳过，成功镜像优先复用', async () => {
  resetGhApiMirrorState();
  const hosts = [host('fast404.example', 9000), host('good.example', 100)];

  await ghApi(SEARCH_PATH, {
    request: fakeRequest((url) => {
      if (url.startsWith('https://api.github.com/')) return jsonRes({ message: 'rate limit exceeded' }, 403);
      if (url.startsWith('https://fast404.example/')) return textRes('Not Found', 404);
      return jsonRes(PAYLOAD);
    }),
    hosts,
  });

  // 第二次调用（例如翻页 / 另一份榜单）：fast404 不再被请求，直接走已成功的 good
  const req2 = fakeRequest((url) => {
    if (url.startsWith('https://api.github.com/')) return jsonRes({ message: 'rate limit exceeded' }, 403);
    if (url.startsWith('https://good.example/')) return jsonRes(PAYLOAD);
    return textRes('should not be called', 500);
  });
  const j2 = await ghApi(SEARCH_PATH, { request: req2, hosts });
  assert.equal(j2.items.length, 2);
  const urls = req2.calls.map((c) => c.url);
  assert.equal(urls.length, 2, '只应请求直连 + good 镜像');
  assert.ok(!urls.some((u) => u.includes('fast404.example')));
  assert.ok(urls[1].startsWith('https://good.example/'));
});

test('镜像返回 200 HTML（非 JSON）也被判定不支持，并继续尝试下一个', async () => {
  resetGhApiMirrorState();
  const req = fakeRequest((url) => {
    if (url.startsWith('https://api.github.com/')) return jsonRes({ message: 'rate limit exceeded' }, 403);
    if (url.startsWith('https://html.example/')) return textRes('<html>mirror portal</html>', 200);
    if (url.startsWith('https://json.example/')) return jsonRes(PAYLOAD);
    return errRes('timeout');
  });
  const hosts = [host('html.example', 8000), host('json.example', 50)];
  const j = await ghApi(SEARCH_PATH, { request: req, hosts });
  assert.equal(j.total_count, 2);
  assert.equal(req.calls.length, 3);
});

test('全部失败时错误信息包含各次尝试与令牌配置提示（未配置 / 已配置）', async () => {
  resetGhApiMirrorState();
  const hosts = [host('dead.example', 100)];
  const req = fakeRequest((url) => {
    if (url.startsWith('https://api.github.com/')) {
      return jsonRes({ message: 'API rate limit exceeded for 78.154.103.49.' }, 403);
    }
    return textRes('404 page not found', 404);
  });

  await assert.rejects(
    () => ghApi(SEARCH_PATH, { request: req, hosts }),
    (e) => {
      assert.match(e.message, /^GitHub 接口暂时不可用（/);
      assert.match(e.message, /直连 403: API rate limit exceeded/);
      assert.match(e.message, /未配置 GITHUB_TOKEN\/GH_TOKEN/);
      assert.match(e.message, /镜像 dead\.example/);
      return true;
    }
  );

  resetGhApiMirrorState();
  process.env.GITHUB_TOKEN = 'configured-token';
  await assert.rejects(
    () => ghApi(SEARCH_PATH, { request: req, hosts }),
    (e) => {
      assert.match(e.message, /已配置 GITHUB_TOKEN 但该令牌仍被限流/);
      return true;
    }
  );
});

test('直连返回畸形 JSON（缺少 items 数组）不被当作成功', async () => {
  resetGhApiMirrorState();
  const req = fakeRequest((url) => {
    if (url.startsWith('https://api.github.com/')) return jsonRes({ total_count: 5 });
    return jsonRes(PAYLOAD);
  });
  const j = await ghApi(SEARCH_PATH, { request: req, hosts: [host('m.example', 10)] });
  assert.equal(j.items.length, 2);
  assert.equal(req.calls.length, 2);
});

test('isApiSearchPayload 只接受带 items 数组且 total_count 合法的对象', () => {
  assert.equal(isApiSearchPayload({ total_count: 0, items: [] }), true);
  assert.equal(isApiSearchPayload({ items: [] }), true);
  assert.equal(isApiSearchPayload({ total_count: 0 }), false);
  assert.equal(isApiSearchPayload({ items: {} }), false);
  assert.equal(isApiSearchPayload({ total_count: '5', items: [] }), false);
  assert.equal(isApiSearchPayload({ message: 'rate limit' }), false);
  assert.equal(isApiSearchPayload(null), false);
});

test('镜像候选按速度从高到低排序，过滤非健康与重复项', () => {
  resetGhApiMirrorState();
  const list = buildMirrorCandidates([
    { host: 'fast.example', baseUrl: 'https://fast.example/', status: 'fast', speedBps: 9000 },
    { host: 'gh-proxy.com', baseUrl: 'https://gh-proxy.com/', status: 'ok', speedBps: 100 },
    { host: 'down.example', baseUrl: 'https://down.example/', status: 'down', speedBps: 9999 },
    { host: 'fast.example', baseUrl: 'https://fast.example', status: 'fast', speedBps: 9000 },
    { host: 'mid.example', baseUrl: 'https://mid.example/', status: 'ok', speedBps: 500 },
  ]);
  const hosts = list.map((x) => x.host);
  assert.deepEqual(hosts, ['fast.example', 'mid.example', 'gh-proxy.com']);
  assert.ok(!hosts.includes('down.example'));
  assert.ok(list.every((x) => x.baseUrl.endsWith('/')));
});
