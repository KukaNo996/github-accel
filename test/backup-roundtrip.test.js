'use strict';

/**
 * 备份 → 导入 → 重建 的回归测试。
 * 用 SEED_DIR 指向临时目录，避免污染仓库内 seed/。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'restore.js');

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `gh-accel-${tag}-`));
}

function bundleOf(hosts, reports) {
  return {
    kind: 'github-accel-backup',
    version: 2,
    exportedAt: '2026-12-04T00:00:00.000Z',
    state: { hosts, logs: [], events: [], trend: [] },
    reports,
  };
}

function writeBundle(dir, data) {
  const p = path.join(dir, 'bundle.json');
  fs.writeFileSync(p, JSON.stringify(data));
  return p;
}

function run(file, seedDir, extra = []) {
  return execFileSync(process.execPath, [SCRIPT, file, ...extra], {
    env: { ...process.env, SEED_DIR: seedDir },
    encoding: 'utf8',
  });
}

test('预览模式不写种子文件', () => {
  const dir = tmpDir('preview');
  const seed = path.join(dir, 'seed');
  const file = writeBundle(dir, bundleOf([{ host: 'a.example.com', status: 'ok' }], []));

  const out = run(file, seed);
  assert.match(out, /以上为预览/);
  assert.equal(fs.existsSync(path.join(seed, 'state.json')), false);
});

test('--apply 写入 state 与 reports', () => {
  const dir = tmpDir('apply');
  const seed = path.join(dir, 'seed');
  const hosts = [
    { host: 'a.example.com', status: 'ok' },
    { host: 'b.example.com', status: 'removed' },
  ];
  const reports = [{ host: 'a.example.com', status: 'approved' }];
  const file = writeBundle(dir, bundleOf(hosts, reports));

  run(file, seed, ['--apply']);

  const state = JSON.parse(fs.readFileSync(path.join(seed, 'state.json'), 'utf8'));
  const saved = JSON.parse(fs.readFileSync(path.join(seed, 'reports.json'), 'utf8'));
  assert.equal(state.hosts.length, 2);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].host, 'a.example.com');
});

test('缺少 kind 的备份被拒绝', () => {
  const dir = tmpDir('bad-kind');
  const seed = path.join(dir, 'seed');
  const file = writeBundle(dir, { state: { hosts: [{ host: 'x.example.com' }] } });

  assert.throws(() => run(file, seed, ['--apply']), /校验失败/);
  assert.equal(fs.existsSync(path.join(seed, 'state.json')), false);
});

test('缺少 hosts 的备份被拒绝', () => {
  const dir = tmpDir('bad-hosts');
  const seed = path.join(dir, 'seed');
  const file = writeBundle(dir, { kind: 'github-accel-backup', state: {} });

  assert.throws(() => run(file, seed, ['--apply']), /缺少 state\.hosts/);
});

test('reports 缺失时按空数组写入', () => {
  const dir = tmpDir('no-reports');
  const seed = path.join(dir, 'seed');
  const data = bundleOf([{ host: 'c.example.com', status: 'fast' }], []);
  delete data.reports;
  const file = writeBundle(dir, data);

  run(file, seed, ['--apply']);
  const saved = JSON.parse(fs.readFileSync(path.join(seed, 'reports.json'), 'utf8'));
  assert.deepEqual(saved, []);
});

test('写入的种子可被 datadir 识别为已初始化', () => {
  const dir = tmpDir('seed-ready');
  const seed = path.join(dir, 'seed');
  const file = writeBundle(dir, bundleOf([{ host: 'd.example.com', status: 'ok' }], []));
  run(file, seed, ['--apply']);

  // datadir 以 state.json + reports.json 是否同时存在判定已初始化
  assert.equal(fs.existsSync(path.join(seed, 'state.json')), true);
  assert.equal(fs.existsSync(path.join(seed, 'reports.json')), true);
});
