'use strict';

const test = require('node:test');
const assert = require('node:assert');
const proxy = require('../lib/proxy-router');

function req(headers = {}, ip = '127.0.0.1') {
  return { headers, socket: { remoteAddress: ip } };
}

test.beforeEach(() => {
  proxy.resetForTest();
  proxy.configure({
    enabled: true,
    token: '',
    allowIps: [],
    rateLimitPerMin: 120,
    retry: 2,
    circuitFailures: 2,
    circuitCooldownMs: 60000,
  });
});

test('区分网页、Release、raw 与归档', () => {
  assert.strictEqual(proxy.parseTarget('https://github.com/jqlang/jq').kind, 'web');
  assert.strictEqual(
    proxy.parseTarget('https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-windows-amd64.exe').kind,
    'file'
  );
  assert.strictEqual(
    proxy.parseTarget('https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore').kind,
    'file'
  );
  assert.strictEqual(
    proxy.parseTarget('https://github.com/jqlang/jq/archive/refs/tags/jq-1.7.1.tar.gz').kind,
    'file'
  );
  assert.strictEqual(proxy.parseTarget('https://github.com/jqlang/jq/raw/master/README.md').kind, 'file');
});

test('拒绝非 GitHub 目标与不安全地址', () => {
  assert.strictEqual(proxy.parseTarget('https://example.com/a'), null);
  assert.strictEqual(proxy.parseTarget('http://127.0.0.1:8080/'), null);
  assert.strictEqual(proxy.parseTarget('https://user:pass@github.com/a/b'), null);
  assert.strictEqual(proxy.parseTarget('javascript:alert(1)'), null);
  assert.strictEqual(proxy.parseTarget(''), null);
});

test('目标统一为 https 并保留查询串', () => {
  const t = proxy.parseTarget('github.com/jqlang/jq?tab=readme');
  assert.ok(t);
  assert.strictEqual(t.url, 'https://github.com/jqlang/jq?tab=readme');
});

test('健康、速度、延迟与成功率共同影响评分', () => {
  const fast = {
    host: 'a.test',
    status: 'fast',
    webOk: true,
    kind: 'both',
    speedBps: 2 * 1024 * 1024,
    latencyMs: 200,
    checks: 10,
    okChecks: 9,
  };
  const slow = {
    host: 'b.test',
    status: 'slow',
    webOk: true,
    kind: 'both',
    speedBps: 100 * 1024,
    latencyMs: 3200,
    checks: 10,
    okChecks: 6,
  };
  assert.ok(proxy.scoreHost(fast, 'web') > proxy.scoreHost(slow, 'web'));
  assert.strictEqual(proxy.scoreHost({ ...fast, webOk: false }, 'web'), -1);
  assert.strictEqual(proxy.scoreHost({ ...fast, kind: 'web' }, 'file'), -1);
  assert.strictEqual(proxy.scoreHost({ ...fast, status: 'down' }, 'web'), -1);
  assert.strictEqual(proxy.scoreHost({ ...fast, status: 'removed' }, 'file'), -1);
});

test('连续失败触发熔断，成功后恢复', () => {
  const h = {
    host: 'c.test',
    status: 'fast',
    webOk: true,
    kind: 'both',
    speedBps: 1024 * 1024,
    latencyMs: 300,
    checks: 5,
    okChecks: 5,
  };
  assert.ok(proxy.scoreHost(h, 'web') >= 0);
  proxy.noteFailure(h.host, 'timeout');
  assert.ok(proxy.scoreHost(h, 'web') >= 0);
  proxy.noteFailure(h.host, 'timeout');
  assert.strictEqual(proxy.scoreHost(h, 'web'), -1);
  proxy.noteSuccess(h.host);
  assert.ok(proxy.scoreHost(h, 'web') >= 0);
});

test('代理强制要求 uid + 有效签名，缺一即拒', () => {
  const userauth = require('../lib/userauth');
  const uid = 'u_test_credential_01';
  const sig = userauth.signUid(uid);
  const url = (qs) => new URL('http://x/proxy?u=https://github.com/a/b' + (qs ? '&' + qs : ''));

  // 无凭据
  assert.strictEqual(proxy.authorize(req(), url('')).code, 401);
  assert.strictEqual(proxy.authorize(req(), url('')).codeName, 'AUTH_REQUIRED');
  // 只有 uid 或只有 sig
  assert.strictEqual(proxy.authorize(req(), url('uid=' + uid)).code, 401);
  assert.strictEqual(proxy.authorize(req(), url('sig=' + sig)).code, 401);
  // 伪造签名
  assert.strictEqual(proxy.authorize(req(), url(`uid=${uid}&sig=forged`)).code, 401);
  assert.strictEqual(proxy.authorize(req(), url(`uid=${uid}&sig=forged`)).codeName, 'AUTH_INVALID');
  // 用他人 uid 复用签名
  assert.strictEqual(proxy.authorize(req(), url(`uid=u_other&sig=${sig}`)).code, 401);
  // 有效凭据：query 与 header 两种形式
  assert.ok(proxy.authorize(req(), url(`uid=${uid}&sig=${sig}`)).ok);
  assert.ok(proxy.authorize(req({ 'x-proxy-uid': uid, 'x-proxy-sig': sig }), url('')).ok);
});

test('IP 白名单支持精确匹配与前缀', () => {
  const userauth = require('../lib/userauth');
  const uid = 'u_test_ip_01';
  const okUrl = new URL(`http://x/proxy?u=https://github.com/a/b&uid=${uid}&sig=${userauth.signUid(uid)}`);

  proxy.configure({ allowIps: ['10.', '192.168.1.5'] });
  assert.ok(proxy.authorize(req({}, '10.1.2.3'), okUrl).ok);
  assert.ok(proxy.authorize(req({}, '192.168.1.5'), okUrl).ok);
  assert.strictEqual(proxy.authorize(req({}, '192.168.1.6'), okUrl).code, 403);
});

test('禁用后拒绝请求', () => {
  proxy.configure({ enabled: false });
  assert.strictEqual(proxy.authorize(req(), new URL('http://x/p')).code, 503);
});

test('clientIp 优先读取 x-forwarded-for 第一段', () => {
  assert.strictEqual(proxy.clientIp(req({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2' })), '1.1.1.1');
  assert.strictEqual(proxy.clientIp(req({}, '9.9.9.9')), '9.9.9.9');
});

test('统计结构稳定且初始为零', () => {
  const s = proxy.stats();
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.totals.total, 0);
  assert.strictEqual(s.byType.web.total, 0);
  assert.strictEqual(s.byType.file.total, 0);
  assert.ok(Array.isArray(s.byHost));
  assert.ok(s.latency.avgMs === 0);
});

test('健康检查返回网页与文件候选数量', () => {
  const h = proxy.health();
  assert.strictEqual(typeof h.ok, 'boolean');
  assert.ok(h.targets.web.includes('github.com'));
  assert.ok(h.targets.file.includes('raw.githubusercontent.com'));
  assert.strictEqual(typeof h.web.available, 'number');
  assert.strictEqual(typeof h.file.available, 'number');
});
