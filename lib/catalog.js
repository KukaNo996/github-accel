'use strict';

/**
 * 候选镜像种子库。
 * 仅作为「爬取起点」：是否真正收录，一律以实测结果为准。
 */

const SEED = [
  { host: 'gh-proxy.com', name: 'GH Proxy', kind: 'download' },
  { host: 'ghfast.top', name: 'GhFast', kind: 'download' },
  { host: 'edgeone.gh-proxy.org', name: 'GH Proxy EdgeOne', kind: 'download' },
  { host: 'gh-proxy.org', name: 'GH Proxy Org', kind: 'download' },
  { host: 'ghproxy.net', name: 'GhProxy Net', kind: 'download' },
  { host: 'ghproxy.vip', name: 'GhProxy VIP', kind: 'download' },
  { host: 'gh.ddlc.top', name: 'DDLC', kind: 'download' },
  { host: 'gh.dpik.top', name: 'Dpik', kind: 'download' },
  { host: 'ghproxy.stevenzxs.cn', name: 'Stevenzxs', kind: 'download' },
  { host: 'github.xxlab.tech', name: 'XXLab', kind: 'download' },
  { host: 'proxy.gitwarp.top', name: 'GitWarp', kind: 'download' },
  { host: 'hub.glowp.xyz', name: 'GlowP', kind: 'download' },
  { host: 'github.boki.moe', name: 'Boki', kind: 'download' },
  { host: 'github.ednovas.xyz', name: 'Ednovas', kind: 'download' },
  { host: 'gh.monlor.com', name: 'Monlor', kind: 'download' },
  { host: 'gh.sixyin.com', name: 'SixYin', kind: 'download' },
  { host: 'gh.chjina.com', name: 'Chjina', kind: 'download' },
  { host: 'gh.noki.icu', name: 'Noki', kind: 'download' },
  { host: 'gh.noki.eu.org', name: 'Noki EU', kind: 'download' },
  { host: 'gh.catmak.name', name: 'Catmak', kind: 'download' },
  { host: 'gh.404cafe.fun', name: '404Cafe', kind: 'download' },
  { host: 'ghm.078465.xyz', name: 'GHM', kind: 'download' },
  { host: 'ghproxy.it', name: 'GhProxy IT', kind: 'download' },
  { host: 'fastgit.cc', name: 'FastGit', kind: 'download' },
  { host: 'g.blfrp.cn', name: 'BLFRP', kind: 'download' },
  { host: 'cdn.gh-proxy.org', name: 'GH Proxy CDN', kind: 'download' },
  { host: 'cdn.crashmc.com', name: 'CrashMC', kind: 'download' },
  { host: 'wget.la', name: 'Wget LA', kind: 'download' },
  { host: 'ghproxy.cxkpro.top', name: 'CXK Proxy', kind: 'download' },
  { host: 'kkgithub.com', name: 'KKGitHub', kind: 'web' },

  // ---- 2026-11-30 从 git.hiwiki.org 镜像清单实测收录 ----
  // 只收通过内容校验的一批；低速与不可达的未纳入，交由定时检测与爬取继续观察
  { host: 'gh.acmsz.top', name: 'Acmsz', kind: 'download' },
  { host: '777.z321.cc.cd', name: 'Z321 777', kind: 'both' },
  { host: 'ghproxy.imciel.com', name: 'Imciel', kind: 'download' },
  { host: 'xsadwsd.kdns.fr', name: 'Xsadwsd', kind: 'both' },
  { host: 'down.mxw.xx.kg', name: 'MXW Down', kind: 'download' },
  { host: 'g.z321.cc.cd', name: 'Z321 G', kind: 'download' },
  { host: 'gh.idayer.com', name: 'IDayer', kind: 'download' },
  { host: 'cdn.akaere.online', name: 'Akaere CDN', kind: 'both' },
  { host: 'gh.my-website.ccwu.cc', name: 'CCWU', kind: 'download' },
  { host: 'tvv.tw', name: 'TVV', kind: 'download' },
  { host: 'gg.z321.cc.cd', name: 'Z321 GG', kind: 'download' },
  { host: 'free.cn.eu.org', name: 'Free CN', kind: 'portal' },
  { host: 'git.669966.xyz', name: '669966', kind: 'download' },
  { host: 'gitproxy.127731.xyz', name: '127731', kind: 'both' },
  { host: 'jiashu.1win.eu.org', name: 'Jiashu', kind: 'download' },
  { host: 'gh.inkchills.cn', name: 'InkChills', kind: 'download' },
  { host: 'github.geekery.cn', name: 'Geekery', kind: 'portal' },
  { host: 'ghp.keleyaa.com', name: 'Keleyaa', kind: 'web' },
  { host: 'gh.meali.top', name: 'Meali', kind: 'portal' },
  { host: 'github.ikgy.top', name: 'IKGY', kind: 'download' },
  { host: 'cfgh.ikgy.top', name: 'IKGY CF', kind: 'download' },
  { host: 'gh.qfmc0721.cc.cd', name: 'QFMC', kind: 'download' },

  // ---- 2026-11-30 从 moretools.app/zh-CN/github-proxy 节点列表实测收录 ----
  // 该页 115 个节点去重后 114 个，逐个校验 raw 内容 + release 吞吐 + 页面代理；
  // 仅收录：内容校验通过、速度 ≥280KB/s、首字节 ≤4s 且尚未收录的节点（29 个）。
  // 逐一复测均无网页代理能力，故统一为 download 类型。
  { host: 'ghproxy.sakuramoe.dev', name: 'SakuraMoe', kind: 'download' }, // 1189KB/s, 494ms
  { host: 'gh.padao.fun', name: 'Padao', kind: 'download' }, // 1031KB/s, 496ms
  { host: 'ghproxy.mirror.skybyte.me', name: 'SkyByte', kind: 'download' }, // 974KB/s, 533ms
  { host: 'ggg.clwap.dpdns.org', name: 'CLWAP', kind: 'download' }, // 519KB/s, 549ms
  { host: 'github.cnxiaobai.com', name: 'CNXiaobai', kind: 'download' }, // 319KB/s, 555ms
  { host: 'github.788787.xyz', name: '788787', kind: 'download' }, // 522KB/s, 570ms
  { host: 'github.ihnic.com', name: 'IHNic', kind: 'download' }, // 432KB/s, 583ms
  { host: 'github.880824.xyz', name: '880824', kind: 'download' }, // 350KB/s, 667ms
  { host: 'git.820828.xyz', name: '820828', kind: 'download' }, // 427KB/s, 692ms
  { host: 'ghproxy.xzhouqd.com', name: 'XzhouQD', kind: 'download' }, // 332KB/s, 696ms
  { host: 'gh.nxnow.top', name: 'NxNow', kind: 'download' }, // 345KB/s, 709ms
  { host: 'getgit.love8yun.eu.org', name: 'Love8Yun', kind: 'download' }, // 305KB/s, 714ms
  { host: 'hub.ddayh.com', name: 'Ddayh', kind: 'download' }, // 316KB/s, 723ms
  { host: 'github.mlmle.cn', name: 'Mlmle', kind: 'download' }, // 368KB/s, 775ms
  { host: 'gh.shiina-rimo.cafe', name: 'Shiina Rimo', kind: 'download' }, // 455KB/s, 784ms
  { host: 'github.tianrld.top', name: 'Tianrld', kind: 'download' }, // 473KB/s, 805ms
  { host: 'github.1ms.xx.kg', name: '1ms', kind: 'download' }, // 532KB/s, 852ms
  { host: 'github.lsdfxdk.nyc.mn', name: 'Lsdfxdk', kind: 'download' }, // 352KB/s, 898ms
  { host: 'github.zzrbk.xyz', name: 'ZZRBK', kind: 'download' }, // 352KB/s, 926ms
  { host: 'gh.996986.xyz', name: '996986', kind: 'download' }, // 397KB/s, 930ms
  { host: 'github.crdz.eu.org', name: 'CRDZ', kind: 'download' }, // 432KB/s, 930ms
  { host: 'proxy.baguoyuyan.com', name: 'Baguoyuyan', kind: 'download' }, // 392KB/s, 951ms
  { host: 'git.tangbai.cc', name: 'TangBai', kind: 'download' }, // 4129KB/s, 1093ms
  { host: 'kenyu.ggff.net', name: 'Kenyu', kind: 'download' }, // 411KB/s, 1126ms
  { host: 'github.boringhex.top', name: 'BoringHex', kind: 'download' }, // 414KB/s, 1171ms
  { host: 'github-proxy.lixxing.top', name: 'Lixxing', kind: 'download' }, // 319KB/s, 1665ms
  { host: 'gp.871201.xyz', name: '871201', kind: 'download' }, // 398KB/s, 1783ms
  { host: 'git.951959483.xyz', name: '951959483', kind: 'download' }, // 429KB/s, 1847ms
  { host: 'gh.198962.xyz', name: '198962', kind: 'download' }, // 284KB/s, 2105ms
];

/**
 * 公开来源：只读镜像清单 / 发布页。
 * `url` 直连；`raw` 需经一个健康镜像转发（直连 raw.githubusercontent 在多数网络下不可达）。
 * 爬取到的域名必须通过实测才会进入目录。
 */
const CRAWL_SOURCES = [
  {
    id: 'gh-search',
    label: 'GitHub 仓库搜索',
    search: true,
  },
  {
    id: 'ghproxy-link',
    label: 'ghproxy.link 发布页',
    url: 'https://ghproxy.link/',
  },
  {
    id: 'gh-proxy-home',
    label: 'gh-proxy.com 首页',
    url: 'https://gh-proxy.com/',
  },
  {
    id: 'ghfast-home',
    label: 'ghfast.top 首页',
    url: 'https://ghfast.top/',
  },
  {
    id: 'hiwiki-mirrors',
    label: 'git.hiwiki.org 镜像清单',
    trust: 'list',
    // 该源是结构化 JSON（mirrors[] 自带 status/latency）：
    // 优先取 status=ok 的条目，比正则扫全文更准，也不会把已下线节点算进候选。
    format: 'hiwiki',
    url: 'https://git.hiwiki.org/data/mirror-speeds.json',
  },
  {
    id: 'list-ghproxy-check',
    label: 'SharerMax/ghproxy-check 节点清单',
    trust: 'list',
    raw: 'https://raw.githubusercontent.com/SharerMax/ghproxy-check/HEAD/README.md',
  },
  {
    id: 'list-ghproxy',
    label: 'weekoo2025/Ghproxy 清单',
    trust: 'list',
    raw: 'https://raw.githubusercontent.com/weekoo2025/Ghproxy/main/README.md',
  },
  {
    id: 'list-gh-proxy',
    label: 'hunshcn/gh-proxy 清单',
    trust: 'list',
    raw: 'https://raw.githubusercontent.com/hunshcn/gh-proxy/master/README.md',
  },
  {
    id: 'list-cn-mirrors',
    label: 'dsh CN-MIRRORS 清单',
    trust: 'list',
    raw: 'https://raw.githubusercontent.com/leiyiqi070630-arch/dsh-tia-mcp-plugin/master/docs/CN-MIRRORS.md',
  },
  // 导航站：页面本身不是镜像，但会罗列多个在用节点。
  // trust: 'proxy' 表示只收「域名带代理语义」的条目，
  // 否则导航页混排的学术镜像、搜索引擎会全部涌进候选池。
  {
    id: 'akams-nav',
    label: 'github.akams.cn 导航',
    trust: 'proxy',
    url: 'https://github.akams.cn/',
  },
  {
    id: 'niostack-nav',
    label: 'niostack 镜像导航',
    trust: 'proxy',
    url: 'https://www.niostack.com/page/8/',
  },
  {
    id: '0niu-mirrors',
    label: '0niu 镜像收藏',
    trust: 'proxy',
    url: 'https://www.0niu.cn/posts/mirror-sites',
  },
];

/** 绝不收录的域名（官方站、CDN、包管理、镜像站自身依赖等） */
const EXCLUDE_HOSTS = new Set([
  'github.com', 'raw.githubusercontent.com', 'gist.github.com', 'gist.githubusercontent.com',
  'codeload.github.com', 'objects.githubusercontent.com', 'api.github.com',
  'githubusercontent.com', 'githubassets.com', 'github.io', 'github.blog',
  'cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'testingcf.jsdelivr.net',
  'raw.githack.com', 'rawcdn.githack.com', 'statically.io', 'shields.io',
  'gitee.com', 'gitcode.com', 'gitlab.com', 'bitbucket.org',
  'aliyun.com', 'tencentyun.com', 'daocloud.io', 'docker.com', 'docker.io',
  'cloudflare.com', 'vercel.app', 'netlify.app', 'pages.dev',
  'w3.org', 'schema.org', 'mozilla.org', 'opensource.org', 'creativecommons.org',
]);

module.exports = { SEED, CRAWL_SOURCES, EXCLUDE_HOSTS };
