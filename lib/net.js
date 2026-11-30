'use strict';

/**
 * 底层 HTTP 探测工具：零依赖，可跟随跳转、限制字节数、测量首字节时间与吞吐。
 */

const https = require('https');
const http = require('http');
const zlib = require('zlib');
const { URL } = require('url');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const AGENTS = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 32 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 32, rejectUnauthorized: false }),
};

const DEFAULT_HEADERS = {
  'User-Agent': UA,
  Accept: '*/*',
  'Accept-Encoding': 'identity',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

/**
 * @param {string} urlStr
 * @param {object} opts
 * @param {number} [opts.maxBytes]    达到该字节数即中断（用于测速）
 * @param {number} [opts.timeoutMs]   整体超时
 * @param {number} [opts.follow]      最大跳转次数
 * @param {number} [opts.keepBody]    保留多少字节正文用于内容校验
 * @returns {Promise<object>}
 */
function request(urlStr, opts = {}) {
  const {
    maxBytes = 512 * 1024,
    timeoutMs = 16000,
    follow = 4,
    keepBody = 12 * 1024,
    headers = {},
  } = opts;

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let ttfb = 0;
    let bytes = 0;
    let redirects = 0;
    let code = 0;
    let ctype = '';
    let location = '';
    let encoding = '';
    let truncated = false;
    const kept = [];
    let keptLen = 0;

    /**
     * 少数站点无视 Accept-Encoding: identity，强制返回 br/gzip。
     * 不处理就会把压缩字本当正文，内容校验必然失败，因此这里兜底解压。
     * 响应被截断时无法解压，直接放弃（正文留空）。
     */
    const decodeBody = (buf) => {
      const enc = String(encoding || '').toLowerCase();
      if (!enc || enc === 'identity' || truncated || !buf.length) return buf;
      const tries =
        enc === 'br'
          ? [zlib.brotliDecompressSync]
          : enc === 'gzip' || enc === 'x-gzip'
            ? [zlib.gunzipSync, zlib.inflateSync]
            : [zlib.inflateSync, zlib.inflateRawSync, zlib.gunzipSync];
      for (const fn of tries) {
        try {
          return fn(buf);
        } catch {
          /* 换一种算法 */
        }
      }
      return buf;
    };

    const done = (extra) => {
      if (settled) return;
      settled = true;
      const totalMs = Date.now() - started;
      const streamMs = Math.max(totalMs - ttfb, 1);
      const raw = Buffer.concat(kept);
      const decoded = decodeBody(raw);
      resolve({
        ok: !extra.error && code >= 200 && code < 400,
        code,
        ttfbMs: ttfb || totalMs,
        totalMs,
        bytes,
        redirects,
        ctype,
        encoding,
        body: decoded.toString('utf8'),
        truncated,
        bps: ttfb && bytes > 0 ? Math.round(bytes / (streamMs / 1000)) : 0,
        ...extra,
      });
    };

    // 收尾统一走 finish：直连失败时只记录错误，由调用方决定是否换镜像重试
    const finish = (extra) => {
      done(extra);
    };

    const go = (u, left) => {
      let p;
      try {
        p = new URL(u);
      } catch {
        return finish({ error: 'invalid-url' });
      }
      if (!/^https?:$/.test(p.protocol)) return finish({ error: 'bad-protocol' });

      const mod = p.protocol === 'http:' ? http : https;

      const reqOpts = {
        protocol: p.protocol,
        hostname: p.hostname,
        port: p.port || (p.protocol === 'http:' ? 80 : 443),
        path: p.pathname + p.search,
        method: 'GET',
        agent: AGENTS[p.protocol],
        headers: { ...DEFAULT_HEADERS, ...headers },
      };

      const doRequest = (opts) => {
        const req = mod.request(opts, (res) => {
          code = res.statusCode || 0;
          ctype = String(res.headers['content-type'] || '');
          encoding = String(res.headers['content-encoding'] || '');

          if (code >= 300 && code < 400 && res.headers.location && left > 0) {
            redirects += 1;
            location = res.headers.location;
            res.resume();
            clearTimeout(timer);
            let next;
            try {
              next = new URL(location, u).toString();
            } catch {
              return finish({ error: 'bad-redirect' });
            }
            return go(next, left - 1);
          }

          res.on('data', (chunk) => {
            if (settled) return;
            if (!ttfb) ttfb = Date.now() - started;
            bytes += chunk.length;
            if (keptLen < keepBody) {
              const slice = chunk.slice(0, keepBody - keptLen);
              kept.push(slice);
              keptLen += slice.length;
            }
            if (bytes >= maxBytes) {
              truncated = true;
              res.destroy();
              clearTimeout(timer);
              finish({});
            }
          });

          res.on('end', () => {
            clearTimeout(timer);
            finish({});
          });

          res.on('error', () => {
            clearTimeout(timer);
            finish({});
          });
        });

        const timer = setTimeout(() => {
          req.destroy(new Error('timeout'));
        }, timeoutMs);

        req.on('error', (err) => {
          clearTimeout(timer);
          finish({ error: err.code || err.message || 'network' });
        });

        req.end();
      };

      doRequest(reqOpts);
    };

    // 先直连；失败时由 finish 自动改走代理重试
    go(urlStr, follow);
  });
}

/** 并发受限的批量执行 */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (cursor < items.length) {
      const i = cursor++;
      try {
        results[i] = await worker(items[i], i);
      } catch (e) {
        results[i] = { error: (e && e.message) || 'worker-error' };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

module.exports = { request, pool, UA };
