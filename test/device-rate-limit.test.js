'use strict';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../lib/config');
const proxy = require('../lib/proxy-router');

const URL_PROXY = new URL('http://localhost/proxy?u=https://github.com/jqlang/jq');

function makeReq(headers = {}, ip = '10.0.0.1', ua = 'device-test-agent/1.0') {
  return {
    method: 'GET',
    headers: { 'user-agent': ua, ...headers },
    socket: { remoteAddress: ip },
  };
}

function makeRes() {
  const headers = {};
  let body = '';
  return {
    statusCode: 0,
    headers,
    headersSent: false,
    writeHead(code, h) {
      this.statusCode = code;
      Object.assign(headers, h);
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
      if (chunk != null) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get body() {
      return body;
    },
  };
}

function device(id) {
  return makeReq({ 'x-device-id': id });
}

const D1 = 'device-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const D2 = 'device-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test.beforeEach(() => {
  proxy.resetForTest();
  proxy.configure({
    enabled: true,
    token: '',
    allowIps: [],
    rateLimitPerMin: 1000,
    deviceRateLimitPerMin: 30,
    deviceBlockViolations: 3,
    deviceViolationWindowMs: 60_000,
    deviceBlockMs: 300_000,
    retry: 2,
    circuitFailures: 2,
    circuitCooldownMs: 60_000,
  });
});

test('默认配置：设备每分钟 30 次，违规 3 次封禁 5 分钟', () => {
  assert.strictEqual(config.proxy.deviceRateLimitPerMin, 30);
  assert.strictEqual(config.proxy.deviceBlockViolations, 3);
  assert.strictEqual(config.proxy.deviceBlockMs, 5 * 60_000);
});

test('同一设备每分钟 30 次：第 31 次触发 429，不同设备互不影响', () => {
  for (let i = 0; i < 30; i++) {
    const r = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
    assert.strictEqual(r.ok, true, `第 ${i + 1} 次应放行`);
  }
  const over = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  assert.strictEqual(over.ok, false);
  assert.strictEqual(over.code, 'DEVICE_RATE_LIMITED');
  assert.ok(over.retryAfterSec >= 1);

  // 另一台设备（同 IP / 同 UA）不受影响
  const other = proxy.consumeDownloadLimit(device(D2), URL_PROXY);
  assert.strictEqual(other.ok, true);
});

test('handle 返回 429 带 Retry-After 与机器可读错误体', async () => {
  const badUrl = new URL('http://localhost/proxy?u=https://example.com/not-allowed');
  for (let i = 0; i < 30; i++) {
    const res = makeRes();
    await proxy.handle({ ...device(D1), method: 'GET' }, res, badUrl);
    assert.strictEqual(res.statusCode, 400, '额度内应通过限流并因目标非法返回 400');
  }
  const res = makeRes();
  await proxy.handle({ ...device(D1), method: 'GET' }, res, badUrl);
  assert.strictEqual(res.statusCode, 429);
  assert.ok(Number(res.headers['Retry-After']) >= 1);
  const body = JSON.parse(res.body);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.code, 'DEVICE_RATE_LIMITED');
  assert.ok(body.retryAfterSec >= 1);
  assert.match(body.error, /秒后重试/);
  assert.ok(body.requestId);
});

test('窗口内多次违规触发短时封禁，封禁期内拒绝，到期自动恢复', async () => {
  proxy.configure({ deviceBlockMs: 60 });
  for (let i = 0; i < 30; i++) assert.strictEqual(proxy.consumeDownloadLimit(device(D1), URL_PROXY).ok, true);

  const v1 = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  const v2 = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  assert.strictEqual(v1.code, 'DEVICE_RATE_LIMITED');
  assert.strictEqual(v2.code, 'DEVICE_RATE_LIMITED');

  const v3 = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  assert.strictEqual(v3.ok, false);
  assert.strictEqual(v3.code, 'DEVICE_BLOCKED');
  assert.strictEqual(v3.blocked, true);
  assert.ok(v3.retryAfterSec >= 1);

  // 封禁期内所有请求直接拒绝（即使额度窗口已重置）
  const during = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  assert.strictEqual(during.ok, false);
  assert.strictEqual(during.code, 'DEVICE_BLOCKED');

  // 封禁期内其他设备仍然正常
  assert.strictEqual(proxy.consumeDownloadLimit(device(D2), URL_PROXY).ok, true);

  // 等待封禁到期后自动解封
  await new Promise((r) => setTimeout(r, 90));
  const after = proxy.consumeDownloadLimit(device(D1), URL_PROXY);
  assert.strictEqual(after.ok, true);
});

test('封禁响应：Retry-After 与剩余秒数清晰', () => {
  const url = URL_PROXY;
  for (let i = 0; i < 33; i++) proxy.consumeDownloadLimit(device(D1), url);
  const res = makeRes();
  const gate = proxy.consumeDownloadLimit(device(D1), url);
  assert.strictEqual(gate.code, 'DEVICE_BLOCKED');
  proxy.sendRateLimited(res, gate, 'req-test');
  assert.strictEqual(res.statusCode, 429);
  assert.ok(Number(res.headers['Retry-After']) >= 1);
  const body = JSON.parse(res.body);
  assert.strictEqual(body.code, 'DEVICE_BLOCKED');
  assert.strictEqual(body.blocked, true);
  assert.ok(body.retryAfterSec >= 1);
  assert.strictEqual(body.retryAfter, body.retryAfterSec);
  assert.match(body.error, /暂时限制/);
});

test('普通状态接口与预检不计入限额，不影响设备限流', () => {
  for (let i = 0; i < 100; i++) {
    proxy.stats();
    proxy.health();
    proxy.logs(10);
    const guard = proxy.peekDownloadLimit(device(D1), URL_PROXY);
    assert.strictEqual(guard.ok, true);
    assert.strictEqual(guard.allowed, true);
  }
  for (let i = 0; i < 30; i++) assert.strictEqual(proxy.consumeDownloadLimit(device(D1), URL_PROXY).ok, true);
  assert.strictEqual(proxy.consumeDownloadLimit(device(D1), URL_PROXY).code, 'DEVICE_RATE_LIMITED');
});

test('无设备指纹时降级为 IP + UA 哈希，同一来源共享额度', () => {
  const a = proxy.resolveDevice(makeReq({}, '10.1.1.1', 'UA-A'), URL_PROXY);
  const b = proxy.resolveDevice(makeReq({}, '10.1.1.1', 'UA-A'), URL_PROXY);
  const c = proxy.resolveDevice(makeReq({}, '10.1.1.1', 'UA-B'), URL_PROXY);
  assert.strictEqual(a.source, 'fallback');
  assert.strictEqual(a.key, b.key);
  assert.notStrictEqual(a.key, c.key);
});

test('签名设备 cookie 绑定设备 ID，伪造请求头无法轮换绕过', () => {
  const res = makeRes();
  proxy.enforceDownloadLimit(device(D1), res, URL_PROXY);
  const setCookie = String(res.headers['Set-Cookie'] || '');
  assert.match(setCookie, /gha_did=/);
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.startsWith('gha_did='));

  const keyA = proxy.resolveDevice(device(D1), URL_PROXY).key;
  // 持有 D1 的有效签名 cookie 时，即使请求头换成 D2 仍按 D1 计数
  const withCookie = proxy.resolveDevice(
    makeReq({ cookie: cookiePair, 'x-device-id': D2 }),
    URL_PROXY
  );
  assert.strictEqual(withCookie.source, 'cookie');
  assert.strictEqual(withCookie.key, keyA);

  // 篡改 cookie 不被信任，且不会按请求头 D2 放行
  const tampered = proxy.resolveDevice(
    makeReq({ cookie: cookiePair.replace(/gha_did=/, 'gha_did=x'), 'x-device-id': D2 }),
    URL_PROXY
  );
  assert.strictEqual(tampered.source, 'fallback-invalid-cookie');
  assert.notStrictEqual(tampered.key, proxy.resolveDevice(device(D2), URL_PROXY).key);
});
