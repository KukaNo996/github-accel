# 统一代理路由（Proxy Router）

对外只暴露一个代理入口，按目标地址自动选择「网页代理」或「文件加速」通道，并在镜像之间做评分、重试与熔断。

## 1. 路由方式

| 入口 | 说明 |
| --- | --- |
| `GET /proxy?u=<目标地址>` | 主入口（唯一入口，`/p` 别名已移除） |
| `HEAD /proxy?u=<文件地址>` | 只返回文件重定向，不下载正文 |

目标地址必须是 GitHub 公开资源，支持以下域名：

- 网页：`github.com`、`www.github.com`、`gist.github.com`
- 文件：`raw.githubusercontent.com`、`codeload.github.com`、`objects.githubusercontent.com`、`gist.githubusercontent.com`

非白名单域名、带用户名密码的 URL、非 80/443 端口一律返回 `400`，避免被当作开放代理或 SSRF 跳板。

## 2. 鉴权：只有代理需要登录

站内其他功能（镜像导航、测速、监控、趋势、上报、`/api/state` 等）**全部匿名可用**，不校验登录态。
只有下面这条链路要求身份：

```text
用户邮箱验证码登录（WorkBuddy 云服务）
  → 前端拿 access token
  → POST /api/proxy/grant   （Authorization: Bearer <token>）
  → 服务端向云服务校验令牌，返回 { uid, sig }
  → 代理链接携带 uid + sig
  → GET /proxy?u=…&uid=…&sig=…
```

| 规则 | 行为 |
| --- | --- |
| 缺 `uid` 或 `sig` | `401`，`code=AUTH_REQUIRED`，提示先登录后重新复制链接 |
| 签名不匹配、或把他人 `uid` 配本签名 | `401`，`code=AUTH_INVALID` |
| `uid` + `sig` 均有效 | 正常转发 |
| 非代理接口 | 不参与鉴权，保持原行为 |

`sig` 是服务端密钥对 `uid` 的 HMAC-SHA256，密钥来自 `PROXY_SIGN_SECRET`，未设置时生成并保存为
运行期目录下的 `proxy-sign-secret.json`。更换密钥会让所有已发出的代理链接失效。

`PROXY_TOKEN` 已废弃：它不再能单独通行，任何请求都必须带用户凭据。

## 3. 接口约定

### 查询参数

| 参数 | 必填 | 取值 | 说明 |
| --- | --- | --- | --- |
| `u` / `url` | 是 | URL 或 `owner/repo` 形式 | 目标地址，未带协议时补 `https://` |
| `uid` | 是 | 字符串 | 用户唯一标识，由 `/api/proxy/grant` 签发 |
| `sig` | 是 | 字符串 | 上述标识的服务端签名；也可用 `X-Proxy-UID` / `X-Proxy-Sig` 请求头 |
| `type` | 否 | `auto`（默认）/ `web` / `file` | 显式指定类型；与自动判定不一致时返回 400 |
| `mode` | 否 | `redirect`（默认）/ `stream` | 仅文件有效；`stream` 由服务端流式转发并支持失败切换 |

### 示例

```bash
# 网页代理（返回重写后的 HTML）
curl -L "http://localhost:12339/proxy?u=https://github.com/jqlang/jq"

# Release 文件：302 到当前最优文件镜像
curl -I "http://localhost:12339/proxy?u=https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-windows-amd64.exe"

# 服务端流式下载：上游失败时自动切换镜像
curl -L -o jq.exe "http://localhost:12339/proxy?u=https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-windows-amd64.exe&mode=stream"

# 带令牌
curl -H "X-Proxy-Token: $PROXY_TOKEN" "http://localhost:12339/proxy?u=https://github.com/jqlang/jq"
curl -H "Authorization: Bearer $PROXY_TOKEN" "http://localhost:12339/proxy?u=https://github.com/jqlang/jq"
```

### 响应头

| 响应头 | 说明 |
| --- | --- |
| `X-Proxy-Type` | `web` / `file` |
| `X-Proxy-Mode` | `rewrite` / `redirect` / `stream` |
| `X-Proxy-Host` | 实际使用的镜像域名，直连为 `direct` |
| `X-Proxy-Attempts` | 本次请求尝试次数 |
| `X-Proxy-Cache` | 网页结果是否命中 4 分钟缓存（`hit` / `miss`） |
| `X-Proxy-Request-Id` | 请求 ID，与日志中的 `id` 对应 |

### 状态码

| 状态码 | 含义 |
| --- | --- |
| `200` | 网页 HTML 或流式文件 |
| `302` | 文件重定向到镜像 |
| `400` | 目标地址不合法、类型不匹配 |
| `401` | 令牌缺失或错误 |
| `403` | 来源 IP 不在白名单 |
| `405` | 非 GET/HEAD，或网页请求使用 HEAD |
| `429` | 设备指纹每分钟超限/短时封禁，或单 IP 超过每分钟限额 |
| `502` | 所有候选镜像均失败 |
| `503` | 代理路由被禁用 |

## 3. 类型判定

满足任一条件即视为文件：

- 路径包含 `/releases/download/`
- 路径包含 `/archive/refs/heads/` 或 `/archive/refs/tags/`
- 路径匹配 `/{owner}/{repo}/raw/`
- 域名为 `raw.githubusercontent.com`、`codeload.github.com`、`objects.githubusercontent.com`、`gist.githubusercontent.com`
- 路径以常见二进制后缀结尾（zip、tar.gz、exe、dmg、apk、jar、pdf、png、mp4 等）

其余视为网页。

## 4. 路由与故障切换

### 候选过滤

- 网页：必须 `webOk=true`，且状态为 `fast` / `ok` / `slow`
- 文件：必须为 `download` 或 `both` 类型，状态同上
- `down` / `removed` / 熔断中的镜像直接排除

### 评分

对每个候选计算 0–1 分：

| 维度 | 权重 | 说明 |
| --- | --- | --- |
| 健康状态 | 0.32 | `fast=1`、`ok=0.85`、`slow=0.45` |
| 下载速度 | 0.28 | 以 5 MB/s 为满分做对数归一化 |
| 历史成功率 | 0.18 | `okChecks / checks`，无数据时按 0.6 |
| 延迟 | 0.12 | 4 秒以上记 0 |
| 当前负载 | 0.10 | `1 / (1 + 在途请求数)` |

`slow` 状态最终再乘 0.6，避免低速镜像抢占。

### 重试与熔断

- 网页：优先直连（可通过 `PROXY_PREFER_DIRECT=0` 关闭），失败后按评分依次尝试 `PROXY_RETRY + 1` 个镜像。
- 文件 `redirect`：直接 302 到评分最高的镜像，由浏览器连接镜像，服务端不占带宽。
- 文件 `stream`：按评分依次尝试，连接失败、非 200、或返回 HTML 错误页时切换到下一个，最多 `PROXY_RETRY + 1` 个。
- 单镜像连续失败达到 `PROXY_CIRCUIT_FAILURES` 次后进入熔断，冷却时间从 `PROXY_CIRCUIT_COOLDOWN_MS` 起指数退避，上限 5 分钟；冷却结束后自动重新参与评分。
- 任意一次成功会清零该镜像的失败计数。

## 5. 鉴权与访问控制

三层控制，均可独立开启：

1. **令牌**：设置 `PROXY_TOKEN` 后，支持 `?token=`、`X-Proxy-Token`、`Authorization: Bearer` 三种传递方式，比较使用常量时间算法。
2. **IP 白名单**：`PROXY_ALLOW_IPS=10.,192.168.1.5,172.16.*`，支持精确 IP、`10.` 前缀与 `172.16.*` 通配。
3. **速率限制**：`PROXY_RATE_LIMIT` 为单 IP 每分钟请求上限，`0` 表示关闭；`PROXY_DEVICE_RATE_LIMIT` 为下载/加速入口（`/proxy`、`/web`、`/api/repo/download`）按设备指纹每分钟请求上限，默认 `30`，`0` 表示关闭设备限流并保留 IP 兜底。
4. **设备指纹与短时封禁**：前端由 localStorage 随机种子 + 浏览器特征哈希生成稳定设备 ID（仅传最终哈希，经 `X-Device-Id` 请求头或 `did` 查询参数传递）；服务端优先使用 HttpOnly 签名 cookie `gha_did` 绑定设备，取不到或 cookie 被篡改时降级为 IP + UA 哈希。同一设备在 `PROXY_DEVICE_VIOLATION_WINDOW_MS`（默认 60 秒）内累计触发 `PROXY_DEVICE_BLOCK_VIOLATIONS`（默认 3 次）次限流后，封禁 `PROXY_DEVICE_BLOCK_MS`（默认 5 分钟），封禁期内所有下载/加速请求返回 `429`（带 `Retry-After`、`code=DEVICE_RATE_LIMITED/DEVICE_BLOCKED` 与剩余秒数 `retryAfterSec`），到期自动解封。`/api/proxy/guard` 只读预检当前设备状态，不消耗额度，供前端点击前展示提示；普通页面、状态与监控接口不参与设备限流。

管理接口 `/api/proxy/logs` 复用同一套鉴权；`/api/proxy/stats` 与 `/api/proxy/health` 为只读监控接口，默认开放。

## 6. 健康检查与监控

| 接口 | 说明 |
| --- | --- |
| `GET /api/proxy/health` | 网页/文件可用候选数、各状态数量、当前熔断列表、引擎数据时间 |
| `GET /api/proxy/stats` | 总请求、成功/失败、重试、熔断次数、流量、按类型与按镜像统计、平均延迟与 P95 |
| `GET /api/proxy/logs?limit=50` | 最近请求日志（受鉴权保护）；IP 仅保存 SHA-256 前 12 位 |

日志与指标均为进程内环形结构，进程重启后清零；需要长期留存时由外部采集 `/api/proxy/stats` 与 `/api/proxy/logs`。

## 7. 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXY_ENABLED` | `1` | `0` 关闭统一入口 |
| `PROXY_TOKEN` | 空 | 访问令牌，空表示不校验 |
| `PROXY_ALLOW_IPS` | 空 | 来源 IP 白名单，逗号分隔 |
| `PROXY_RATE_LIMIT` | `120` | 单 IP 每分钟上限，`0` 关闭 |
| `PROXY_DEVICE_RATE_LIMIT` | `30` | 设备指纹每分钟下载/加速上限，`0` 关闭设备限流 |
| `PROXY_DEVICE_BLOCK_VIOLATIONS` | `3` | 违规窗口内触发限流多少次后封禁 |
| `PROXY_DEVICE_VIOLATION_WINDOW_MS` | `60000` | 违规次数统计窗口（毫秒） |
| `PROXY_DEVICE_BLOCK_MS` | `300000` | 设备封禁时长（毫秒），到期自动解封 |
| `PROXY_RETRY` | `2` | 失败后额外尝试的镜像数（0–5） |
| `PROXY_WEB_TIMEOUT_MS` | `15000` | 网页抓取超时 |
| `PROXY_STREAM_TIMEOUT_MS` | `20000` | 流式下载连接超时 |
| `PROXY_PREFER_DIRECT` | `1` | 网页是否优先直连 GitHub |
| `PROXY_CIRCUIT_FAILURES` | `2` | 触发熔断的连续失败次数 |
| `PROXY_CIRCUIT_COOLDOWN_MS` | `60000` | 初始冷却时间，按指数退避 |
| `PROXY_LOG_LIMIT` | `200` | 日志环形缓冲条数（20–1000） |

配置通过启动环境注入，项目不内置 dotenv；示例见 `.env.example`。

## 8. 限制与注意事项

- 仅代理 GitHub 公开只读资源，不支持登录、提交、Issue 等写操作。
- 不代理 `api.github.com`，避免把 API 配额暴露给外部调用方。
- 网页代理会移除脚本与限制性 CSP/X-Frame-Options，只保留样式、图片与导航链接；依赖 JavaScript 的页面可能不完整。
- 网页结果缓存 4 分钟，同一地址的重复访问直接命中缓存；文件重定向不缓存，始终按当前健康度重新选择镜像。
- `redirect` 模式下浏览器直连镜像，若镜像在重定向后失效，客户端需重新请求；需要服务端兜底时使用 `mode=stream`。
- 流式下载会占用服务器带宽与连接，高并发场景建议优先 `redirect`。
- 统计与日志为单进程内存态，多实例部署时各实例独立，需在网关层汇总。
