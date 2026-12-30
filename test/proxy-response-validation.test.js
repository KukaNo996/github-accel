'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const proxy = require('../lib/proxy-router');
const engine = require('../lib/engine');
const { validateProxyResponse } = require('../lib/response-validation');

function response(overrides = {}) {
  const body = overrides.body == null ? '' : String(overrides.body);
  return {
    ok: true,
    code: 200,
    ctype: 'text/html; charset=utf-8',
    body,
    bytes: overrides.bytes != null ? overrides.bytes : Buffer.byteLength(body),
    ...overrides,
  };
}

function makeReq() {
  return {
    method: 'GET',
    headers: { 'user-agent': 'proxy-validation-test/1.0' },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function makeRes() {
  const headers = {};
  const chunks = [];
  return {
    statusCode: 0,
    headers,
    headersSent: false,
    writeHead(code, h) {
      this.statusCode = code;
      Object.assign(headers, h || {});
      this.headersSent = true;
      return this;
    },
    setHeader(k, v) {
      headers[k] = v;
    },
    getHeader(k) {
      return headers[k];
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.headersSent = true;
    },
    get body() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

function configureStubProxy() {
  proxy.configure({
    enabled: true,
    token: '',
    allowIps: [],
    rateLimitPerMin: 1000,
    deviceRateLimitPerMin: 0,
    retry: 1,
    preferDirect: false,
    webTimeoutMs: 3000,
    circuitFailures: 2,
    circuitCooldownMs: 60_000,
  });
}

function stubHost(port) {
  return {
    host: 'stub.test',
    baseUrl: `http://127.0.0.1:${port}/`,
    status: 'fast',
    webOk: true,
    kind: 'both',
    speedBps: 2 * 1024 * 1024,
    latencyMs: 100,
    checks: 10,
    okChecks: 10,
  };
}

async function withStub(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const prevHosts = engine.state.hosts;
  engine.state.hosts = [stubHost(port)];
  try {
    await fn(port);
  } finally {
    engine.state.hosts = prevHosts;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test.beforeEach(() => {
  proxy.resetForTest();
  configureStubProxy();
});

/* ----------------------------- 纯响应校验 ----------------------------- */

test('合法 GitHub 页面：短页面也可通过校验', () => {
  const html =
    '<!DOCTYPE html><html><head><title>octocat/Hello-World</title></head>' +
    '<body><a href="https://github.com/octocat/Hello-World">GitHub</a></body></html>';
  const v = validateProxyResponse(response({ body: html }), 'https://github.com/octocat/Hello-World');
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.kind, 'html');
});

test('git info/refs 响应：Smart HTTP 广告通过校验', () => {
  const target = 'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack';
  const body = '001e# service=git-upload-pack\n0000';
  const v = validateProxyResponse(
    response({ ctype: 'application/x-git-upload-pack-advertisement', body }),
    target
  );
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.kind, 'git');
  assert.strictEqual(v.body, body);
});

test('git info/refs 目标返回 HTML 错误页：失败原因明确且不是裸 HTTP 200', () => {
  const target = 'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack';
  const v = validateProxyResponse(
    response({ body: '<html><title>Error</title><body>Bad Gateway</body></html>' }),
    target
  );
  assert.strictEqual(v.ok, false);
  assert.notStrictEqual(v.error, 'HTTP 200');
  assert.match(v.error, /HTTP 200/);
  assert.match(v.error, /HTML/);
});

test('JSON：合法响应通过，损坏或错误 JSON 被拦截', () => {
  const target = 'https://github.com/octocat/Hello-World';
  const ok = validateProxyResponse(
    response({ ctype: 'application/json; charset=utf-8', body: '{"ok":true,"items":[1,2]}' }),
    target
  );
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.kind, 'json');

  const broken = validateProxyResponse(response({ ctype: 'application/json', body: '{not-json' }), target);
  assert.strictEqual(broken.ok, false);
  assert.match(broken.error, /JSON/);

  const errObj = validateProxyResponse(
    response({ ctype: 'application/json', body: '{"error":"upstream failed"}' }),
    target
  );
  assert.strictEqual(errObj.ok, false);
  assert.match(errObj.error, /JSON 错误响应/);
});

test('纯文本：合法响应通过，错误文本被拦截', () => {
  const target = 'https://github.com/octocat/Hello-World';
  const ok = validateProxyResponse(
    response({ ctype: 'text/plain; charset=utf-8', body: 'Hello from GitHub\n' }),
    target
  );
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.kind, 'text');

  const bad = validateProxyResponse(
    response({ ctype: 'text/plain; charset=utf-8', body: '404 Not Found' }),
    target
  );
  assert.strictEqual(bad.ok, false);
  assert.ok(!/^HTTP 200$/.test(bad.error));
  assert.match(bad.error, /错误文本/);
});

test('200 错误页、劫持页、空响应均被拦截且原因准确', () => {
  const target = 'https://github.com/octocat/Hello-World';

  const errorPage = validateProxyResponse(
    response({ body: '<html><head><title>502 Bad Gateway</title></head><body>Bad Gateway</body></html>' }),
    target
  );
  assert.strictEqual(errorPage.ok, false);
  assert.match(errorPage.error, /错误页面/);
  assert.notStrictEqual(errorPage.error, 'HTTP 200');

  const hijack = validateProxyResponse(
    response({ body: '<html><head><title>Mirror Home</title></head><body>Welcome</body></html>' }),
    target
  );
  assert.strictEqual(hijack.ok, false);
  assert.match(hijack.error, /劫持|GitHub/);

  const empty = validateProxyResponse(response({ body: '', bytes: 0 }), target);
  assert.strictEqual(empty.ok, false);
  assert.match(empty.error, /正文为空/);

  const blank = validateProxyResponse(response({ ctype: 'text/plain', body: '   \n' }), target);
  assert.strictEqual(blank.ok, false);
  assert.match(blank.error, /正文为空/);
});

test('非 200 状态按真实状态码报错', () => {
  const v = validateProxyResponse(
    response({ code: 502, ctype: 'text/html', body: '<html>Bad Gateway</html>' }),
    'https://github.com/octocat/Hello-World'
  );
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.error, 'HTTP 502');
});

test('历史遗留的 HTTP 200 误熔断不会计入失败，也不会触发熔断', () => {
  const h = {
    host: 'legacy.test',
    status: 'fast',
    webOk: true,
    kind: 'both',
    speedBps: 1024 * 1024,
    latencyMs: 200,
    checks: 5,
    okChecks: 5,
  };
  proxy.noteFailure(h.host, 'HTTP 200');
  proxy.noteFailure(h.host, 'direct:200');
  assert.strictEqual(proxy.isSpuriousSuccessError('HTTP 200'), true);
  assert.strictEqual(proxy.isSpuriousSuccessError('HTTP 200 返回了错误页面'), false);
  assert.ok(proxy.scoreHost(h, 'web') >= 0);
  assert.deepStrictEqual(proxy.health().circuits, []);
});

/* ----------------------------- 本地桩服务集成 ----------------------------- */

test('本地桩服务：git info/refs 200 正常透传且不触发熔断', async () => {
  const advertisement = '001e# service=git-upload-pack\n0000';
  await withStub(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
      res.end(advertisement);
    },
    async () => {
      const target = 'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack';
      const url = new URL('http://localhost/proxy?u=' + encodeURIComponent(target));
      const res = makeRes();
      await proxy.handle(makeReq(), res, url);
      assert.strictEqual(res.statusCode, 200);
      assert.match(res.headers['Content-Type'], /application\/x-git-upload-pack-advertisement/);
      assert.strictEqual(res.headers['X-Proxy-Mode'], 'passthrough');
      assert.strictEqual(res.body, advertisement);
      assert.deepStrictEqual(proxy.health().circuits, []);
      assert.strictEqual(proxy.stats().byType.web.fail, 0);
    }
  );
});

test('本地桩服务：正常 GitHub 页面改写成功，短 HTML 不再被长度阈值误判', async () => {
  await withStub(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>octocat/Hello-World</title></head><body>' +
          '<a href="https://github.com/octocat/Hello-World">GitHub repo</a></body></html>'
      );
    },
    async () => {
      const target = 'https://github.com/octocat/Hello-World';
      const url = new URL('http://localhost/proxy?u=' + encodeURIComponent(target));
      const res = makeRes();
      await proxy.handle(makeReq(), res, url);
      assert.strictEqual(res.statusCode, 200);
      assert.match(res.headers['Content-Type'], /text\/html/);
      assert.strictEqual(res.headers['X-Proxy-Mode'], 'rewrite');
      assert.match(res.body, /\/web\?u=/);
      assert.deepStrictEqual(proxy.health().circuits, []);
    }
  );
});

test('本地桩服务：200 错误页真实失败并触发熔断，lastError 说明原因', async () => {
  await withStub(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>502 Bad Gateway</title></head><body>Bad Gateway</body></html>');
    },
    async () => {
      const target = 'https://github.com/octocat/Hello-World';
      const url = new URL('http://localhost/proxy?u=' + encodeURIComponent(target));

      const first = makeRes();
      await proxy.handle(makeReq(), first, url);
      assert.strictEqual(first.statusCode, 502);
      assert.match(JSON.parse(first.body).error, /HTTP 200 返回了错误页面/);

      const second = makeRes();
      await proxy.handle(makeReq(), second, url);
      assert.strictEqual(second.statusCode, 502);

      const circuits = proxy.health().circuits;
      assert.strictEqual(circuits.length, 1);
      assert.strictEqual(circuits[0].host, 'stub.test');
      assert.match(circuits[0].lastError, /HTTP 200 返回了错误页面/);
      assert.notStrictEqual(circuits[0].lastError, 'HTTP 200');
    }
  );
});

test('本地桩服务：纯文本 / JSON 透传成功且保留原始 Content-Type', async () => {
  await withStub(
    (req, res) => {
      if (req.url.includes('/json')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end('{"ok":true}');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('plain text from github\n');
    },
    async () => {
      const textUrl = new URL(
        'http://localhost/proxy?u=' + encodeURIComponent('https://github.com/octocat/Hello-World')
      );
      const textRes = makeRes();
      await proxy.handle(makeReq(), textRes, textUrl);
      assert.strictEqual(textRes.statusCode, 200);
      assert.match(textRes.headers['Content-Type'], /text\/plain/);
      assert.strictEqual(textRes.headers['X-Proxy-Mode'], 'passthrough');
      assert.strictEqual(textRes.body, 'plain text from github\n');

      const jsonUrl = new URL(
        'http://localhost/proxy?u=' + encodeURIComponent('https://github.com/octocat/Hello-World/json')
      );
      const jsonRes = makeRes();
      await proxy.handle(makeReq(), jsonRes, jsonUrl);
      assert.strictEqual(jsonRes.statusCode, 200);
      assert.match(jsonRes.headers['Content-Type'], /application\/json/);
      assert.strictEqual(jsonRes.body, '{"ok":true}');
      assert.deepStrictEqual(proxy.health().circuits, []);
    }
  );
});
