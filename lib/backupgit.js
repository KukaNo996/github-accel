'use strict';

/**
 * 备份数据同步到 Git 远端（默认 Gitee）
 *
 * 目的：整机重装或换机器时运行期目录一无所有，需要有地方能取回数据。
 *
 * 仓库布局（分支 BACKUP_GIT_BRANCH，Gitee 默认 master）：
 *   latest.json   最新一份全量备份，恢复入口
 *   index.json    各份备份索引（含相对上一份的节点增删改）
 *
 * 为什么只保留这两份、并且用 --amend 覆盖提交：
 *  - 每小时同步一次，若每份都新增文件，git 历史按小时膨胀（单份约 370KB，一天近 9MB），
 *    几十天就把仓库撑坏；覆盖式提交让仓库体积恒等于「当前数据」的大小。
 *  - 历史版本留在本地 backups/daily/，Git 端只做「最新状态的镜像」。
 *
 * 绝不用旧数据覆盖新数据：推送前先读远端 latest.json 的 at，
 * 远端时间不早于本次数据就直接跳过。即便本机时钟错乱、多个实例同时同步，
 * 也只会让新数据停下，不会把远端已有的新数据盖掉。
 *
 * 认证：Gitee 不支持匿名推送，需提供私人令牌，二选一：
 *   BACKUP_GIT_TOKEN=<令牌>
 *   BACKUP_GIT_REMOTE=https://<user>:<令牌>@gitee.com/<user>/<repo>.git
 *
 * 所有 git 调用都带超时且禁用交互提示；失败只记录、不抛出——
 * 同步失败绝不能影响站点本身。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REMOTE = (process.env.BACKUP_GIT_REMOTE || 'https://gitee.com/KukaNo996/github-go.git').trim();
const TOKEN = (process.env.BACKUP_GIT_TOKEN || '').trim();
const BRANCH = (process.env.BACKUP_GIT_BRANCH || 'master').trim();
const WORK_DIR = process.env.BACKUP_GIT_DIR
  ? path.resolve(process.env.BACKUP_GIT_DIR)
  : path.join(os.homedir(), '.github-accel-backup-git');
const GIT_TIMEOUT = Math.max(15000, Number(process.env.BACKUP_GIT_TIMEOUT_MS || 60000));

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' };

function enabled() {
  return Boolean(REMOTE);
}

/** 令牌拼进 URL：Gitee 接受 https://oauth2:<token>@ 与 https://<user>:<token>@ */
function authRemote() {
  if (!REMOTE || !TOKEN) return REMOTE;
  if (REMOTE.includes('@')) return REMOTE; // 已在 URL 里带了凭据
  return REMOTE.replace(/^https:\/\//i, `https://oauth2:${encodeURIComponent(TOKEN)}@`);
}

/** 不要把带令牌的地址写进日志 */
function safeRemote() {
  return String(REMOTE).replace(/\/\/[^@/]*@/, '//***@');
}

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: opts.cwd || WORK_DIR,
    timeout: opts.timeout || GIT_TIMEOUT,
    env: GIT_ENV,
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

let gitChecked = null;
function hasGit() {
  if (gitChecked !== null) return gitChecked;
  try {
    execFileSync('git', ['--version'], { timeout: 8000, stdio: 'ignore', env: GIT_ENV });
    gitChecked = true;
  } catch {
    gitChecked = false;
  }
  return gitChecked;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 准备本地工作副本：已存在就对齐远端最新，不存在就克隆（空仓库则初始化） */
function ensureWorkCopy() {
  fs.mkdirSync(path.dirname(WORK_DIR), { recursive: true });

  if (!fs.existsSync(path.join(WORK_DIR, '.git'))) {
    if (fs.existsSync(WORK_DIR)) fs.rmSync(WORK_DIR, { recursive: true, force: true });
    try {
      git(['clone', '-q', '--depth', '1', '--branch', BRANCH, authRemote(), WORK_DIR], {
        cwd: path.dirname(WORK_DIR),
      });
      return 'cloned';
    } catch {
      fs.mkdirSync(WORK_DIR, { recursive: true });
      git(['init', '-q']);
      git(['remote', 'add', 'origin', authRemote()]);
      return 'inited';
    }
  }

  try {
    git(['fetch', '-q', 'origin', BRANCH]);
    git(['reset', '-q', '--hard', `origin/${BRANCH}`]);
    return 'updated';
  } catch {
    return 'offline'; // 拉取失败仍允许尝试推送，由版本闸门把关
  }
}

/**
 * 把一份备份推到远端。
 * @param {object} bundle 全量备份包（backupjob.collect() 的产物）
 * @param {object} index  备份索引
 */
function sync(bundle, index) {
  if (!enabled()) return { skipped: true, reason: 'not-configured' };
  if (!hasGit()) return { skipped: true, reason: 'git-missing' };
  if (!bundle || !Array.isArray(bundle.hosts) || !bundle.hosts.length) {
    return { skipped: true, reason: 'bad-bundle' };
  }

  const started = Date.now();
  try {
    const mode = ensureWorkCopy();

    // —— 版本闸门：远端比本次新就不推，防止旧数据覆盖新数据 ——
    const remoteLatest = readJsonSafe(path.join(WORK_DIR, 'latest.json'));
    const remoteAt = remoteLatest && remoteLatest.at ? new Date(remoteLatest.at).getTime() : 0;
    const localAt = new Date(bundle.at).getTime();
    if (remoteAt && remoteAt > localAt) {
      return {
        ok: true,
        skipped: true,
        reason: 'remote-newer',
        remoteAt: remoteLatest.at,
        costMs: Date.now() - started,
      };
    }

    fs.mkdirSync(WORK_DIR, { recursive: true });
    fs.writeFileSync(path.join(WORK_DIR, 'latest.json'), JSON.stringify(bundle));
    if (index) fs.writeFileSync(path.join(WORK_DIR, 'index.json'), JSON.stringify(index));

    git(['add', '-A']);

    // 有提交就覆盖它（保持仓库体积恒定），否则新建首个提交
    let canAmend = true;
    try {
      git(['rev-parse', '--verify', 'HEAD']);
    } catch {
      canAmend = false;
    }

    const ident = ['-c', 'user.name=github-accel-backup', '-c', 'user.email=backup@localhost'];
    const msg = `sync ${bundle.at}: ${bundle.hosts.length} 节点 / ${(bundle.reports || []).length} 条上报`;

    try {
      // 用新说明覆盖：--no-edit 会让提交信息永远停在第一次的内容，
      // 远端看起来像是「107 节点」而实际已是 114，排查时极易误判
      if (canAmend) git([...ident, 'commit', '-q', '--amend', '-m', msg]);
      else git([...ident, 'commit', '-q', '-m', msg]);
    } catch {
      return { ok: true, skipped: true, reason: 'no-change', mode, costMs: Date.now() - started };
    }

    // 覆盖式提交必须 force；配合上面的版本闸门，不会把更新的远端内容冲掉
    git(['push', '-q', '--force', 'origin', `HEAD:${BRANCH}`], { timeout: GIT_TIMEOUT });
    return { ok: true, mode, branch: BRANCH, costMs: Date.now() - started };
  } catch (e) {
    const msg = ((e && (e.stderr || e.message)) || 'unknown').toString().trim().split('\n').slice(-2).join(' ');
    return { ok: false, error: msg.slice(0, 300), costMs: Date.now() - started };
  }
}

/**
 * 从远端取最新备份（供全新安装时恢复数据）。
 * 走 git clone 而非 raw 链接：私有仓库带令牌也能用，也不依赖远端是否提供 raw 服务。
 */
function restoreLatest() {
  if (!enabled()) return { ok: false, reason: 'not-configured' };
  if (!hasGit()) return { ok: false, reason: 'git-missing' };

  const tmp = path.join(os.tmpdir(), `gha-restore-${Date.now()}`);
  try {
    // 启动期调用，超时要比同步更短：宁可退回仓库快照，也不让站点启动挂在这里
    const restoreTimeout = Math.min(GIT_TIMEOUT, Number(process.env.BACKUP_GIT_RESTORE_TIMEOUT_MS || 25000));
    git(['clone', '-q', '--depth', '1', '--branch', BRANCH, authRemote(), tmp], {
      cwd: os.tmpdir(),
      timeout: restoreTimeout,
    });
    const file = path.join(tmp, 'latest.json');
    if (!fs.existsSync(file)) return { ok: false, reason: 'latest.json-missing' };
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!bundle || !Array.isArray(bundle.hosts) || !bundle.hosts.length) {
      return { ok: false, reason: 'empty-bundle' };
    }
    return { ok: true, bundle, source: `git:${safeRemote()}#${BRANCH}` };
  } catch (e) {
    const msg = ((e && (e.stderr || e.message)) || 'unknown').toString().trim().split('\n').slice(-2).join(' ');
    return { ok: false, reason: msg.slice(0, 200) };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败可忽略 */
    }
  }
}

function info() {
  return {
    enabled: enabled(),
    remote: enabled() ? safeRemote() : '',
    branch: BRANCH,
    tokenSet: Boolean(TOKEN),
    gitAvailable: hasGit(),
  };
}

module.exports = { sync, restoreLatest, info, enabled };
