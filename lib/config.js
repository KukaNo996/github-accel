'use strict';

/**
 * 全局配置与判定阈值。
 */

// 已剔除镜像复检周期：高成功率节点更快复测（15 分钟），其余保持 30 分钟。
// 扫描 tick 默认取两者较小值，否则 30 分钟的定时器会让 15 分钟策略失效。
const quarantineRetryMs = Number(process.env.QUARANTINE_RETRY_MS || 30 * 60 * 1000);
const quarantineHighRateRetryMs = Number(process.env.QUARANTINE_HIGH_RATE_RETRY_MS || 15 * 60 * 1000);
const quarantineMinRetryMs = Math.min(quarantineRetryMs, quarantineHighRateRetryMs);
const envQuarantineSweepMs = Number(process.env.QUARANTINE_SWEEP_MS || quarantineMinRetryMs);
const crawlIntervalMs = Number(process.env.CRAWL_INTERVAL_MS || 3 * 60 * 60 * 1000);

const config = {
  // 端口来源兼容三种约定：PORT（通用）、SERVER_PORT（Pterodactyl/Wispbyte 等面板注入）、默认 12339
  port: Number(process.env.PORT || process.env.SERVER_PORT || 12339),

  // 检测节奏：抽样高频轮转 + 全量低频兜底
  // 抽样每分钟随机抽 1 个节点做轻量校验，单站平均每小时仅命中 1~2 次
  roundIntervalMs: Number(process.env.ROUND_INTERVAL_MS || 60 * 1000),
  // 全量每 1 小时把目录内所有节点完整检测一遍（唯一负责健康判定与剔除）
  fullIntervalMs: Number(process.env.FULL_INTERVAL_MS || 60 * 60 * 1000),
  // 全量重测改为分片滚动：每批只测固定百分比的节点，按间隔错峰推进，
  // 避免一次任务把全部节点打一遍（既慢又容易触发镜像站风控）。
  shardPercent: Math.min(100, Math.max(5, Number(process.env.FULL_SHARD_PERCENT || 20))),
  shardIntervalMs: Number(process.env.FULL_SHARD_INTERVAL_MS || 10 * 60 * 1000),
  // 同一节点两次完整检测的最小间隔，防止分片游标回绕后立刻重复测同一站
  hostMinGapMs: Number(process.env.HOST_MIN_GAP_MS || 30 * 60 * 1000),
  crawlIntervalMs,
  // 爬取可用性：请求驱动的陈旧补偿；超过间隔 + 10 分钟未完成才补跑，冷却 10 分钟防抖
  crawlWakeStaleMs: Number(process.env.CRAWL_WAKE_STALE_MS || crawlIntervalMs + 10 * 60 * 1000),
  crawlWakeCooldownMs: Number(process.env.CRAWL_WAKE_COOLDOWN_MS || 10 * 60 * 1000),
  // 手动/接口触发爬取的冷却
  crawlManualCooldownMs: Number(process.env.CRAWL_MANUAL_COOLDOWN_MS || 5 * 60 * 1000),
  // 实测未通过的候选在冷却期内不再重复占用候选名额，避免老失效域名挤掉新节点
  crawlRejectCooldownMs: Number(process.env.CRAWL_REJECT_COOLDOWN_MS || 12 * 60 * 60 * 1000),
  crawlMaxCandidates: Math.max(1, Number(process.env.CRAWL_MAX_CANDIDATES || 30)),
  bootDelayMs: 2500,
  // 请求驱动的陈旧补偿：托管沙箱在零访问时回收进程，定时器随之停摆，
  // 下次访问时数据可能已滞后数小时。这里把「有请求进来」当作唤醒信号，
  // 数据超过 kickStaleMs 未更新就异步补跑一轮，让访问本身成为更新触发器。
  // 冷却时间避免同一批页面请求（html/css/js/api）重复触发。
  kickStaleMs: Number(process.env.KICK_STALE_MS || 8 * 60 * 1000),
  kickCooldownMs: Number(process.env.KICK_COOLDOWN_MS || 3 * 60 * 1000),
  // 并发压低 + 每个镜像之间留间隔：宁可慢一点，也不要给镜像站造成压力
  // 单站请求量已从「每小时 18 次」降到「每小时 1 次全量 + 2 次抽样」，
  // 并发一并降到 2，降低同一时刻触发风控的概率。
  concurrency: 2,
  hostGapMs: 700,
  manualCooldownMs: 5 * 60 * 1000,
  // 已剔除镜像的手动「重新测试」冷却：同一镜像每小时仅允许触发一次
  manualRetestCooldownMs: Number(process.env.MANUAL_RETEST_COOLDOWN_MS || 60 * 60 * 1000),

  // 判定阈值
  thresholds: {
    minSpeedBps: 280 * 1024, // 低于 280KB/s 视为低速
    fastSpeedBps: 1024 * 1024, // 高于 1MB/s 视为极速
    maxLatencyMs: 4000, // 首字节超过 4s 视为响应异常
    failThreshold: 3, // 连续 3 次失败 → 移除
    slowThreshold: 2, // 连续 2 轮低速 → 移除
    // 已剔除镜像复检分级：
    // - 其余已剔除镜像：默认每 30 分钟复检一次；
    // - 高成功率已剔除镜像：默认每 15 分钟复检一次，尽快发现恢复并自动重新收录。
    quarantineRetryMs,
    quarantineHighRateRetryMs,
    // 「成功率高」判定：历史成功率 okChecks / checks 达到阈值，且总检测次数不低于最小样本数。
    // 最小样本数避免 checks=1/okChecks=1 这类小样本被误判为稳定高成功率节点。
    quarantineHighRateThreshold: Math.min(
      1,
      Math.max(0, Number(process.env.QUARANTINE_HIGH_RATE_THRESHOLD || 0.8))
    ),
    quarantineHighRateMinChecks: Math.max(1, Number(process.env.QUARANTINE_HIGH_RATE_MIN_CHECKS || 5)),
    // 复检扫描定时器的 tick：不超过较短复检周期，保证 15 分钟策略按 15 分钟生效
    quarantineSweepMs: Math.max(1000, Math.min(quarantineMinRetryMs, envQuarantineSweepMs)),
    // 单轮最多复检的节点数；超量时优先安排高成功率且已到期的节点
    quarantineMaxBatch: Math.max(1, Number(process.env.QUARANTINE_MAX_BATCH || 12)),
  },

  // 校验样本：必须是稳定存在、体积小、可校验特征的公开文件
  fixtures: {
    raw: {
      label: 'raw 文件',
      url: 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore',
      minBytes: 1800,
      maxBytes: 6000,
      marker: 'node_modules',
    },
    // 备用形态：部分镜像只放行 github.com，不放行 raw.githubusercontent.com。
    // 同一份文件、同一段特征，因此判定标准完全一致。
    rawAlt: {
      label: 'raw 文件（github.com 路径）',
      url: 'https://github.com/github/gitignore/raw/main/Node.gitignore',
      minBytes: 1800,
      maxBytes: 6000,
      marker: 'node_modules',
    },
    speed: {
      label: 'release 附件',
      url: 'https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-windows-amd64.exe',
      // 只取前若干字节即可算出吞吐
      sampleBytes: 1200 * 1024,
      minBytes: 400 * 1024,
      timeoutMs: 14000,
    },
    page: {
      label: '仓库页面',
      url: 'https://github.com/sindresorhus/is',
      minBytes: 20000,
      marker: 'sindresorhus',
    },
  },

  // 统一代理路由：/proxy?u=<目标地址>
  // 代理强制登录：请求需携带 uid + sig（由 /api/proxy/grant 用云服务登录态签发），
  // 未携带或签名不符一律 401。token 字段仅为兼容旧配置保留，已不参与鉴权。
  proxy: {
    enabled: process.env.PROXY_ENABLED !== '0',
    token: '',
    // 逗号分隔的 IP 或前缀（如 "10.,192.168."）；为空表示不限制来源
    allowIps: String(process.env.PROXY_ALLOW_IPS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    rateLimitPerMin: Number(process.env.PROXY_RATE_LIMIT || 120),
    // 设备指纹限流（下载/加速入口）：按设备指纹每分钟计数，默认 30 次；0 表示关闭设备限流，
    // 仅保留上面的 IP 级限流作为兜底。设备指纹缺失时服务端降级为 IP + UA 哈希。
    deviceRateLimitPerMin: Math.max(0, Number(process.env.PROXY_DEVICE_RATE_LIMIT ?? 30)),
    // 封禁规则：deviceViolationWindowMs 窗口内累计触发 deviceBlockViolations 次限流后，
    // 封禁该设备 deviceBlockMs（默认 5 分钟），期间所有下载/加速请求返回 429，到期自动解封。
    deviceBlockViolations: Math.max(1, Number(process.env.PROXY_DEVICE_BLOCK_VIOLATIONS || 3)),
    deviceViolationWindowMs: Math.max(1000, Number(process.env.PROXY_DEVICE_VIOLATION_WINDOW_MS || 60_000)),
    deviceBlockMs: Math.max(1000, Number(process.env.PROXY_DEVICE_BLOCK_MS || 5 * 60_000)),
    retry: Math.max(0, Math.min(Number(process.env.PROXY_RETRY || 2), 5)),
    webTimeoutMs: Number(process.env.PROXY_WEB_TIMEOUT_MS || 15000),
    streamTimeoutMs: Number(process.env.PROXY_STREAM_TIMEOUT_MS || 20000),
    preferDirect: process.env.PROXY_PREFER_DIRECT !== '0',
    circuitFailures: Math.max(1, Number(process.env.PROXY_CIRCUIT_FAILURES || 2)),
    circuitCooldownMs: Number(process.env.PROXY_CIRCUIT_COOLDOWN_MS || 60000),
    logLimit: Math.min(1000, Math.max(20, Number(process.env.PROXY_LOG_LIMIT || 200))),
  },

  // 可选的云归档（默认不启用）
  // 凭据一律从环境变量注入，不写入源码；缺省时 pushCloud 直接返回 cloud-not-configured，
  // 服务自动降级为纯本地快照模式，不影响其余功能。
  cloud: {
    endpoint: process.env.CLOUD_ENDPOINT || '',
    publishableKey: process.env.CLOUD_PUBLISHABLE_KEY || '',
    ingestToken: process.env.CLOUD_INGEST_TOKEN || '',
    rpc: process.env.CLOUD_RPC || 'ingest_snapshot',
  },

  // 历史留存
  maxLogs: 600,
  maxEvents: 120,
  maxTrendPoints: 48,
};

module.exports = config;
