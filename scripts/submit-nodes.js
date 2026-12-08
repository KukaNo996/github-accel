'use strict';
/**
 * 把本地探测通过的节点提交到线上站点（走站点自身的「镜像上报」接口 /api/report）。
 * 服务端会独立复测一次，以服务端判定为最终结果；已收录的节点跳过，不占用配额。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASE = process.env.BASE || 'https://github-go.wispbyte.app';
const PROBE = process.env.PROBE || path.join(ROOT, 'data/probe-1208.json');
const OUT = process.env.OUT || path.join(ROOT, 'data/submit-1208.json');
const CONCURRENCY = Number(process.env.C || 3);
const UA = 'github-accel-node-import/1.0 (+local-verify)';

async function liveHosts() {
  const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(30000) });
  const j = await r.json();
  return new Set((j.hosts || []).map((h) => h.host || h.baseUrl || '').filter(Boolean));
}

async function submit(host) {
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + '/api/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': UA },
      body: JSON.stringify({ url: `https://${host}/`, note: '批量导入：本地实测通过后提交' }),
      signal: AbortSignal.timeout(180000),
    });
    const j = await res.json().catch(() => ({}));
    return {
      host,
      httpStatus: res.status,
      ok: Boolean(j.ok),
      status: j.status || (j.code ? 'error:' + j.code : ''),
      kind: j.kind || '',
      lists: j.lists || [],
      metrics: j.metrics || null,
      reason: j.reason || '',
      message: j.message || '',
      costMs: Date.now() - t0,
    };
  } catch (e) {
    return { host, httpStatus: 0, ok: false, status: 'network_error', reason: e.message, message: e.message, costMs: Date.now() - t0 };
  }
}

(async () => {
  const probe = JSON.parse(fs.readFileSync(PROBE, 'utf8'));
  const pass = probe.nodes.filter((n) => n.status === 'fast' || n.status === 'ok');
  const have = await liveHosts();
  const todo = pass.filter((n) => !have.has(n.host));
  const already = pass.filter((n) => have.has(n.host)).map((n) => n.host);

  console.log(`本地通过 ${pass.length}；线上已收录 ${already.length}；待提交 ${todo.length}\n`);

  const results = [];
  let cursor = 0;
  let done = 0;
  const t0 = Date.now();
  async function worker() {
    while (cursor < todo.length) {
      const item = todo[cursor++];
      const r = await submit(item.host);
      results.push({ ...r, localStatus: item.status, localKind: item.kind });
      done += 1;
      console.log(`[${done}/${todo.length}] ${r.host} -> ${r.status || r.message.slice(0, 40)} ${r.ok ? 'OK' : ''}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length || 1) }, worker));

  results.sort((a, b) => a.host.localeCompare(b.host));
  const g = (s) => results.filter((r) => r.status === s);
  const summary = {
    submittedAt: new Date().toISOString(),
    base: BASE,
    localPassed: pass.length,
    alreadyInLibrary: already.length,
    submitted: results.length,
    approved: g('approved').length,
    exists: g('exists').length,
    rejected: g('rejected').length,
    failed: results.filter((r) => !['approved', 'exists', 'rejected'].includes(r.status)).length,
    elapsedMs: Date.now() - t0,
  };
  fs.writeFileSync(OUT, JSON.stringify({ summary, alreadyInLibrary: already, results }, null, 2));

  console.log('\n=== 汇总 ===\n' + JSON.stringify(summary, null, 2));
  if (g('approved').length) {
    console.log('\n=== 新收录 ===');
    g('approved').forEach((r) => console.log(`${r.host}\t${r.kind}\t${(r.lists || []).join(' + ')}\t${r.message}`));
  }
  if (g('rejected').length) {
    console.log('\n=== 服务端复测未通过 ===');
    g('rejected').forEach((r) => console.log(`${r.host}\t${r.reason}\t${r.message}`));
  }
  const other = results.filter((r) => !['approved', 'exists', 'rejected'].includes(r.status));
  if (other.length) {
    console.log('\n=== 异常 ===');
    other.forEach((r) => console.log(`${r.host}\t${r.status}\t${r.message}`));
  }
})();
