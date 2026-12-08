'use strict';

/**
 * 极简 .env 加载
 *
 * 托管面板（如 Wispbyte）的环境变量是写进服务器上的 .env 文件，而不是注入到
 * 控制台环境。Node 本身不会自动读它，此前只有 deploy.sh 会 source，
 * 平台直接以 node server.js 启动时，这些配置对进程不可见——
 * 表现就是「面板里明明填了，程序却说没配」。
 *
 * 这里在进程启动最早期把 .env 读进 process.env，不覆盖已有值
 * （真正的环境变量优先级更高），也不支持复杂语法：
 * 只处理 KEY=VALUE、# 注释、成对引号。够用且不会有解析惊喜。
 */

const fs = require('fs');
const path = require('path');

function parse(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      // 去掉行尾注释（前面必须有空白，避免吃掉值里的 #）
      const hash = val.search(/\s#/);
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

/**
 * 依次尝试候选路径，第一个存在的就用。
 * 面板把环境文件放在容器根，实际项目又常在 /home/container，两处都找。
 */
function load(candidates) {
  const list = candidates || [
    path.join(process.cwd(), '.env'),
    path.join(__dirname, '..', '.env'),
    '/.env',
    path.join(require('os').homedir(), '.env'),
  ];

  for (const file of list) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // 不存在或不可读，试下一个
    }
    const vars = parse(text);
    const applied = [];
    for (const [k, v] of Object.entries(vars)) {
      if (process.env[k] === undefined || process.env[k] === '') {
        process.env[k] = v;
        applied.push(k);
      }
    }
    console.log(`[env] 已加载 ${file}：${applied.length}/${Object.keys(vars).length} 项生效`);
    return { file, applied };
  }
  return null;
}

module.exports = { load, parse };
