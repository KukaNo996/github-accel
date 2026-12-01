'use strict';

/**
 * 数据源扩充与候选分配回归测试。
 *
 * 背景：曾出现「源抓到了 60+ 节点，但新增为 0」的情况——
 * 所有源的候选混排后按域名关键词截断前 30，被单个大源占满，
 * 其他源的真实节点根本没机会进入实测。这里锁住分配与解析行为。
 */

const test = require('node:test');
const assert = require('node:assert');
const { extractStructured, pickProxyLike, distributeCandidates, normalizeHost } = require('../lib/crawler');

test('结构化清单只取 status=ok 的节点', () => {
  const body = JSON.stringify({
    updatedAt: '2026-11-30T23:40:59Z',
    mirrors: [
      { key: 'a.example', base: 'https://a.example/', status: 'ok' },
      { key: 'b.example', base: 'https://b.example/', status: 'down' },
      { key: 'c.example', base: 'https://c.example/', status: 'ok' },
      { key: 'd.example', base: 'https://d.example/' }, // 无状态：保留
    ],
  });
  const hosts = extractStructured(body);
  assert.deepEqual(hosts, ['a.example', 'c.example', 'd.example']);
});

test('非 JSON 或结构不符时返回 null，回退到正则提取', () => {
  assert.equal(extractStructured('<html>not json</html>'), null);
  assert.equal(extractStructured(JSON.stringify({ foo: 'bar' })), null);
});

test('导航页只保留带代理语义的域名', () => {
  const hosts = [
    'ghfast.top',
    'gh-proxy.com',
    'scholar.lanfanshu.cn',
    'ac.scmor.com',
    'github.akams.cn',
    '7ed.net',
  ];
  const picked = pickProxyLike(hosts);
  assert.ok(picked.includes('ghfast.top'));
  assert.ok(picked.includes('gh-proxy.com'));
  assert.ok(picked.includes('github.akams.cn'));
  assert.ok(!picked.includes('scholar.lanfanshu.cn'), '学术镜像应被过滤');
  assert.ok(!picked.includes('ac.scmor.com'), '搜索镜像应被过滤');
});

test('非 GitHub 加速的镜像站不得混入候选', () => {
  const noise = [
    'npmmirror.com', // npm 镜像
    'mirrors.sustech.edu.cn', // 高校镜像
    'proxy.vvvv.ee', // Docker 代理
    'cdn.akams.cn', // 导航站自身的 CDN
    'kms.akams.cn', // 无关子域
  ];
  assert.deepEqual(pickProxyLike(noise), [], '泛化 mirror/proxy 关键词不应放行');
});

test('normalizeHost 拒绝路径与端口，保留纯域名', () => {
  assert.equal(normalizeHost('https://ghfast.top/path?x=1'), 'ghfast.top');
  assert.equal(normalizeHost('ghfast.top:443'), 'ghfast.top');
  assert.equal(normalizeHost('github.com'), '', '官方站必须排除');
});

test('候选按源轮流分配，大源不得挤占小源', () => {
  const big = Array.from({ length: 60 }, (_, i) => `ghproxy${i}.example.com`);
  const small = ['ghfast.top', 'gh-proxy.com'];
  const picked = distributeCandidates([big, small], 30);

  assert.ok(picked.includes('ghfast.top'), '小源节点必须进入候选');
  assert.ok(picked.includes('gh-proxy.com'), '小源节点必须进入候选');
  assert.ok(picked.length <= 30, '不得超过上限');
  // 小源只贡献 2 个，大源最多占剩余 28 个
  assert.ok(picked.filter((h) => h.includes('example.com')).length <= 28);
});

test('候选去重，同一域名不重复计入', () => {
  const picked = distributeCandidates([['ghfast.top', 'ghfast.top'], ['ghfast.top']], 30);
  assert.equal(picked.filter((h) => h === 'ghfast.top').length, 1);
});
