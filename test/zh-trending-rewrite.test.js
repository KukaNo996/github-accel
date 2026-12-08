'use strict';

/**
 * 中文热榜判定 + 代理页脚本剥离的回归测试。
 *
 * 这两处的共同点：判定逻辑错一点，表现都是「页面能开但内容不对」——
 * 中文榜混进英文项目、代理页残留 script 被 CSP 拦下刷控制台。
 * 因此都用纯函数测，不依赖网络。
 */

const test = require('node:test');
const assert = require('node:assert');

const { looksZhRepo, hasZhTopic } = require('../lib/trending');
const { rewrite } = require('../lib/webproxy');

/* ---------------- 中文项目判定 ---------------- */

test('标了 chinese topic 的仓库判为中文项目', () => {
  assert.equal(hasZhTopic({ topics: ['chinese', 'cookbook'] }), true);
  assert.equal(looksZhRepo({ name: 'HowToCook', description: 'Programmer guide', topics: ['chinese'] }), true);
});

test('topic 大小写不敏感', () => {
  assert.equal(hasZhTopic({ topics: ['Chinese'] }), true);
  assert.equal(hasZhTopic({ topics: ['ZH-CN'] }), true);
});

test('描述是中文但没打 topic 也判为中文项目', () => {
  assert.equal(
    looksZhRepo({ name: 'd2l-zh', description: '《动手学深度学习》：面向中文读者、能运行、可讨论', topics: [] }),
    true
  );
});

test('仓库名含汉字判为中文项目', () => {
  assert.equal(looksZhRepo({ name: '中文分词工具', description: '', topics: [] }), true);
});

test('作者名含汉字判为中文项目', () => {
  // 接口原始形态（owner 是对象）与 mapRepo 之后（owner 是字符串）都要能识别
  assert.equal(looksZhRepo({ name: 'tool', description: '', owner: { login: '张三' }, topics: [] }), true);
  assert.equal(looksZhRepo({ name: 'tool', description: '', owner: '张三', topics: [] }), true);
});

test('纯英文项目不会被误判', () => {
  const en = [
    { name: 'react', description: 'The library for web and native user interfaces', topics: ['ui'] },
    { name: 'free-programming-books', description: 'Freely available programming books', topics: ['books'] },
    // README 里出现「中文」二字的英文站，不能靠 description 蒙对
    { name: 'system-design-primer', description: 'Learn how to design large-scale systems', topics: [] },
  ];
  en.forEach((it) => assert.equal(looksZhRepo(it), false, it.name + ' 被误判为中文'));
});

test('一句英文里夹两个汉字不算中文描述', () => {
  assert.equal(looksZhRepo({ name: 'x', description: 'A tool for 中文 users to do things', topics: [] }), false);
});

test('字段缺失不抛异常', () => {
  assert.equal(looksZhRepo({}), false);
  assert.equal(hasZhTopic({}), false);
  assert.equal(hasZhTopic({ topics: null }), false);
});

/* ---------------- 代理页脚本剥离 ---------------- */

const SCRIPTS = {
  标准闭合: '<div><script src="a.js"></script></div>',
  大写: '<div><SCRIPT SRC="a.js"></SCRIPT></div>',
  闭合标签带空格: '<div><script src="a.js"></script ></div>',
  XHTML自闭合: '<div><script src="a.js"/></div>',
  正文截断: '<div><p>hi</p><script src="a.js">',
  多行属性: '<script\n src="a.js"\n></script>',
  属性含大于号: '<script data-x="a>b" src="a.js"></script>',
};

for (const [name, html] of Object.entries(SCRIPTS)) {
  test(`脚本剥离：${name}`, () => {
    const out = rewrite(html, null);
    assert.ok(!/<script/i.test(out), `仍残留 script：${out}`);
    assert.ok(!/<\/script/i.test(out), `仍残留闭合标签：${out}`);
  });
}

test('内联事件处理器一并去掉（CSP 下必然被拦，留着只是噪音和假按钮）', () => {
  const out = rewrite('<button onclick="go()" onmouseover=\'x()\'>点我</button>', null);
  assert.ok(!/on(click|mouseover)\s*=/i.test(out), out);
  assert.ok(out.includes('点我'), '正文不能被动到');
});

test('正常内容不受影响', () => {
  const html = '<p class="note">on sale now</p><a href="/x">link</a><img src="https://a/b.png">';
  const out = rewrite(html, null);
  assert.ok(out.includes('on sale now'), '文本被误删');
  assert.ok(out.includes('https://a/b.png'), '图片地址被误删');
  assert.ok(out.includes('/web?u='), '站内链接未被改写');
});

test('CDN 预连接与 preload 提示一并移除（它们同样会被 CSP 拦）', () => {
  const html =
    '<link rel="preconnect" href="https://x"><link rel="preload" as="script" href="a.js"><p>ok</p>';
  const out = rewrite(html, null);
  assert.ok(!/preconnect|preload/i.test(out), out);
  assert.ok(out.includes('<p>ok</p>'));
});
