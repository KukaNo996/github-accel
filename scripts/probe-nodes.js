'use strict';
/* 批量探测节点清单：复用 lib/checks.js，判定标准与服务端 /api/report 完全一致 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { checkMirror } = require(path.join(ROOT, 'lib/checks.js'));
const { normalizeHost } = require(path.join(ROOT, 'lib/crawler.js'));

const SRC = process.env.SRC || path.join(ROOT, 'data/nodes-1208.json');
const OUT = process.env.OUT || path.join(ROOT, 'data/probe-1208.json');
const CONCURRENCY = Number(process.env.C || 10);

const src = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const hosts = [];
const skipped = [];
src.nodes.forEach((raw, idx) => {
  const h = normalizeHost(raw) || normalizeHost('https://' + raw + '/');
  if (!h) return skipped.push({ host: raw, why: '域名校验不通过' });
  if (hosts.some((x) => x.host === h)) return skipped.push({ host: raw, why: '重复' });
  hosts.push({ host: h, idx: idx + 1 });
});

async function one(item) {
  const t0 = Date.now();
  try {
    const r = await checkMirror(item.host, null, { kind: 'auto' });
    return {
      ...item,
      status: r.status,
      kind: r.kind,
      latencyMs: r.latencyMs || 0,
      speedBps: r.speedBps || 0,
      reason: r.reason || '',
      httpCode: r.httpCode || 0,
      detail: {
        rawOk: r.detail.rawOk,
        speedOk: r.detail.speedOk,
        pageOk: r.detail.pageOk,
        portalOk: r.detail.portalOk,
        rawError: r.detail.rawError || '',
        pageError: r.detail.pageError || '',
      },
      costMs: Date.now() - t0,
    };
  } catch (e) {
    return { ...item, status: 'down', kind: 'download', latencyMs: 0, speedBps: 0, reason: e.message, httpCode: 0, detail: {}, costMs: Date.now() - t0 };
  }
}

(async () => {
  const out = [];
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < hosts.length) {
      const r = await one(hosts[cursor++]);
      out.push(r);
      done += 1;
      if (done % 10 === 0) console.log(`progress ${done}/${hosts.length}`);
    }
  }
  const t0 = Date.now();
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, hosts.length) }, worker));
  out.sort((a, b) => a.idx - b.idx);

  const usable = out.filter((r) => r.status === 'fast' || r.status === 'ok');
  const slow = out.filter((r) => r.status === 'slow');
  const down = out.filter((r) => r.status === 'down');

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      { probedAt: new Date().toISOString(), total: out.length, usable: usable.length, slow: slow.length, down: down.length, skipped, elapsedMs: Date.now() - t0, nodes: out },
      null,
      2
    )
  );

  const line = (r) =>
    `${String(r.idx).padStart(3)} ${r.host.padEnd(36)} ${r.status.padEnd(5)} ${String(r.kind).padEnd(8)} ${String(r.latencyMs).padStart(5)}ms ${String(Math.round(r.speedBps / 1024)).padStart(6)}KB/s  ${r.reason || r.detail.rawError || ''}`;
  console.log('\n=== 可用（fast/ok） ===');
  usable.forEach((r) => console.log(line(r)));
  console.log('\n=== 缓慢 ===');
  slow.forEach((r) => console.log(line(r)));
  console.log('\n=== 不可用 ===');
  down.forEach((r) => console.log(line(r)));
  if (skipped.length) console.log('\n=== 跳过 ===\n' + skipped.map((s) => `${s.host}  ${s.why}`).join('\n'));
  console.log(`\n合计 ${out.length}：可用 ${usable.length} / 缓慢 ${slow.length} / 不可用 ${down.length}，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
})();
