# GitHub 加速地址采集与上报报告

- 采集时间：2026-12-04 11:27–11:52（GMT+8）
- 目标站点：https://github-accel.app.workbuddy.host/?sharecode=GJ7PPK7UAM
- 上报接口：`POST /api/report`（服务端实测后收录）
- 数据快照：站点目录 `GET /api/public/catalog.json`（上报前 107 条、上报后 119 条）

## 1. 结论摘要

| 指标 | 数量 |
| --- | --- |
| 采集原始条目 | 134 |
| 去重后唯一主机 | 122 |
| 其中：与站点已有记录重复（跳过） | 17 |
| 其中：本轮内部重复（合并） | 12 |
| 新增候选 | 105 |
| 实际提交上报 | 54 |
| **新增收录** | **12** |
| 上报未通过（服务端实测） | 32 |
| 上报被拒（地址格式不支持） | 10 |
| 未上报（主动跳过） | 51 |

站点侧核验：目录 `total` 由 107 增至 119，`active` 98→110，`healthy` 86→97，新增条目与本轮"已收录"清单完全一致，无重复入库。

## 2. 采集范围与来源

| 来源 | 条数 | 说明 |
| --- | --- | --- |
| lzwme/blog-examples「ghproxy-sites」列表 | 87 | 社区维护的 gh-proxy 系站点清单，含逐站可用性标记 |
| github.akams.cn 节点列表 | 83 | 2026-12-04 当日抓取的节点清单（贡献节点 + 检索节点） |
| 公开汇总文章（腾讯云社区、CSDN、个人实测博客等） | 20+ | 用于补齐整站镜像、clone 加速、粘贴式工具站等类别 |

覆盖的四个用途类别：raw 文件下载加速、Release/资源下载加速、git 仓库克隆加速（前缀代理形态或 `gitclone.com` 形态）、网页代理与整站镜像入口。

## 3. 校验与判定口径

1. **格式校验**：统一解析为 `scheme://host[:port]/`，剔除 `github.com` / `raw.githubusercontent.com` 自身、非法域名、非域名型地址；保留端口（`IP:port` 形式的自建反代必须带端口）。
2. **去重**：先与站点目录 107 条主机名做精确比对，再做本轮内部去重与 `www.` 别名比对（`www.ghpr.cc` 与库中 `ghpr.cc` 判为同一服务）。
3. **有效性初筛**（本地，按站点实测口径）：
   - raw 内容校验：`<base>https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore`，要求返回 1800–20000 字节且含 `node_modules`；
   - Release 吞吐：`jq-1.7.1/jq-windows-amd64.exe` 取 400 KB 以上样本计算速率；
   - 页面代理：`github.com/sindresorhus/is` 返回 HTML、≥20 KB 且含特征串；
   - 工具站：首页 HTML ≥2 KB、含 github/加速/proxy 等关键词、非域名停放页。
4. **DNS 复核**：本机 DNS 存在污染与超时，改用公共 DoH（`doh.pub` / `dns.alidns.com`）判定域名是否真实存在，避免把"本机解析失败"误判为"域名不存在"。
5. **最终判定**：以上报接口返回为准。站点在服务端重新实测（raw 内容 + Release 吞吐 + 页面代理 + 工具站四项），通过任一能力即收录。

## 4. 新增收录明细（12 条）

### 4.1 文件加速型（4）

| 主机 | 根地址 | 实测速率 | 来源 |
| --- | --- | --- | --- |
| hk.gh-proxy.com | https://hk.gh-proxy.com/ | 3006 KB/s | lzwme 列表（gh-proxy.com 香港节点） |
| gh.beimengvv.xyz | https://gh.beimengvv.xyz/ | 738 KB/s | akams 节点列表 |
| gh.qninq.cn | https://gh.qninq.cn/ | 694 KB/s | lzwme 列表 |
| ghproxy.kman.xyz | https://ghproxy.kman.xyz/ | 562 KB/s | lzwme 列表 |

### 4.2 工具站 / 入口页型（8）

| 主机 | 根地址 | 响应 | 说明 | 来源 |
| --- | --- | --- | --- | --- |
| ghproxy.cianogame.top | https://ghproxy.cianogame.top/ | 93 ms | 前缀代理，首页可作工具页 | lzwme 列表 |
| git.bdnb.cn | https://git.bdnb.cn/ | 281 ms | GitHub 中文版整站镜像，支持仓库检索 | 腾讯云社区（2026） |
| gitclone.com | https://gitclone.com/ | 404 ms | 整站镜像 + clone 缓存（`gitclone.com/github.com/owner/repo.git`） | 公开汇总文章 |
| xiake.pro | https://xiake.pro/ | 763 ms | 网页镜像入口 | 公开汇总文章 |
| gh-proxy.net | https://gh-proxy.net/ | 821 ms | 工具页入口 | 公开汇总文章 |
| toolwa.com | https://toolwa.com/github/ | 1059 ms | 粘贴式 Release/压缩包加速工具页 | 公开汇总文章 |
| git.40609891.xyz | https://git.40609891.xyz/ | 1110 ms | 前缀代理，首页可作工具页 | lzwme 列表 |
| ghproxy.cfd | https://ghproxy.cfd/ | 2942 ms | 前缀代理，首页可作工具页 | 公开汇总文章 |

## 5. 上报未通过（32 条，按服务端归因）

| 归因 | 数量 | 主机 |
| --- | --- | --- |
| 返回内容不是 GitHub 文件（仅网页代理或不支持拼接） | 14 | ghproxy.cc、ghproxy.link、github.ur1.fun、gitproxy.click、ghproxy.cn、ghps.cc、gh.pylas.xyz、ghp.arslantu.xyz、ghproxy.1888866.xyz、gh.chaoyi996.com、webdav.camus.xyz、github.tmby.shop、gh.tryxd.cn、ghproxy.monkeyray.net |
| 连接超时 | 7 | bgithub.xyz、gh.llkk.cc、ghgo.xyz、git.yylx.win、github.limoruirui.com、github.moeyy.xyz、ql.133.info |
| 站点拒绝访问（403，多防盗链） | 5 | gh.222322.xyz、ghpxy.hwinzniej.top、github.7boe.top、gh.927223.xyz、down.mxw.qzz.io |
| 路径不被支持（404） | 3 | cdn.moran233.xyz、ghp.miaostay.com、cccc…cc.cc |
| HTTPS 证书异常 | 1 | ghp.ml1.one |
| 连接被拒绝 | 1 | git.19970301.xyz |
| 速度低于收录阈值 | 1 | gh.jjj.gv.uy |

## 6. 未上报（跳过 51 条）

| 跳过原因 | 数量 | 说明 |
| --- | --- | --- |
| 无解析记录 | 22 | 公共 DNS 与 DoH 均无 A 记录，无法验证存在性，按"不编造不可验证地址"原则剔除 |
| IP:port 非域名型地址 | 22 | 站点 `normalizeHost` 仅接受域名型根地址，提交必被判"格式不正确"，故未提交 |
| 近期已测（历史记录已判未通过） | 4 | gh.ruan.dpdns.org、github.nswrz.cn、github-cf.947563.xyz、ghf.无名氏.top |
| 本机不可达且无可用性证据 | 1 | gh.zhai.edu.pl（DNS 有解析，本机连接超时） |
| 重复（www 别名） | 1 | www.ghpr.cc（与库中 ghpr.cc 同一服务） |
| 不适用 | 1 | mirrors.tuna.tsinghua.edu.cn/github-release（子路径归档镜像，按主机收录会误判为工具站） |

另有 9 条 IP 型地址（含 IP:port）已提交，均被接口以"域名格式不正确"拒绝，计入"上报被拒（地址格式不支持）"10 条之中（另 1 条为 `*.workers.dev` 多级子域）。

## 7. 主要发现

1. **社区清单的时效性衰减明显**：lzwme 列表快照更新于 2025-07，其中多数条目已失效；87 条中通过服务端实测的仅 5 条。akams 当日节点清单的通过率相对更高。
2. **网页代理 / 整站镜像类是当前最薄弱环节**：本轮 0 条通过"网页代理（web）"能力测试。被广泛引用的 `bgithub.xyz`（连接超时）、`github.ur1.fun`（402 反爬）、`kkgithub.com`（库中已剔除）均不可用，实际可用入口回落为 `gitclone.com`、`xiake.pro`、`git.bdnb.cn` 这类"工具站型"页面。
3. **前缀代理的服务端差异较大**：同一批 hunshcn/gh-proxy 系站点中，仅放行 `github.com` 路径而不放行 `raw.githubusercontent.com` 的站点较多，这类站点在"返回内容不是 GitHub 文件"一项上集中失败，但页面可用，最终按工具站或直接淘汰处理。
4. **本机网络限制会低估可用性**：本机对部分海外域名（如 `github.moeyy.xyz`、`mirror.ghproxy.com`）存在连接超时，本地初筛与站点实测结论在本轮基本一致，但该一致性依赖两者处于相近网络环境，跨区域复核仍有必要。

## 8. 产出文件

| 文件 | 内容 |
| --- | --- |
| `reports/github-accel-addresses-2026-12-04.csv` | 105 条候选全量清单：主机、根地址、用途、解析地址、HTTP 码、速率、上报状态、结果说明、来源与来源链接 |
| `data/tmp/mirror-collect-20261204/` | 采集过程数据：候选池、本地初筛结果、DoH 结果、上报回执、前后目录快照 |

> 说明：本报告仅收录经公开来源出现、且经 DNS 或服务端实测至少一项验证的地址；未能验证存在性的地址一律未上报，也未写入清单的"已收录"部分。
