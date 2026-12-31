const repo = 'https://github.com/Fracizz/QingCode'

export default {
  lang: 'zh-CN',
  ogLocale: 'zh_CN',
  path: '/zh/',
  assets: '/assets/zh',
  title: 'QingCode：电脑上改代码，手机上接着聊',
  description: '在自己的电脑和服务器上运行 Claude Code、Codex 和 pi，离开电脑后用手机继续同一个对话。',
  skip: '跳到主要内容',
  nav: { label: '主导航', open: '打开菜单', close: '关闭菜单', features: '功能', start: '快速开始', faq: '常见问题', docs: '帮助文档', releases: '版本发布', download: '下载' },
  docsUrl: `${repo}/blob/master/帮助文档.md`,
  stars: '在 GitHub 查看 QingCode',
  sample: '截图和时间均为演示数据，点击截图可放大。',
  hero: {
    title: '电脑上改代码，<br>手机上接着聊',
    text: '在自己的电脑和服务器上运行 Claude Code、Codex 和 pi。对话留在运行它的机器上，用手机打开的还是同一个。',
    download: '下载 QingCode',
    downloadFor: '下载 {name} 版',
    source: '在 GitHub 查看源码',
    latest: '最新版本',
    platforms: '支持 Windows、macOS、Linux 和 Android',
    desktopAlt: 'Claude Code 在 dev-linux 上复现重复下单，对话中显示失败的测试，右侧是修复的代码差异',
    phoneAlt: '手机顶部选中 dev-linux，列表里是同一个「修复重复下单」对话',
  },
  agents: {
    title: '用你自己的 <wbr>Agent 和账号',
    text: 'QingCode 运行你安装并登录的官方程序，不内置模型，不代理模型请求，也不读取或保存 Agent 凭据。',
    list: [
      ['claude', 'Claude Code', 'https://code.claude.com/docs/en/overview', '运行 <code>claude</code>，再输入 <code>/login</code>'],
      ['codex', 'Codex', 'https://github.com/openai/codex', '运行 <code>codex login</code>'],
      ['pi', 'pi', 'https://github.com/earendil-works/pi', '在 pi 中配置模型提供方'],
    ],
  },
  relay: {
    title: '关掉窗口，Agent 继续跑',
    text: '对话和终端运行在目标机上。合上笔记本或网络中断后，换任意一台设备重新连接，都能接回原来的对话。',
    chart: '一次对话的时间线：电脑在 18:05 断开，dev-linux 全程运行，手机在 18:20 接入',
    lanes: ['电脑', 'dev-linux', '手机'],
    connected: '已连接',
    working: 'Claude Code 工作中',
    waiting: '等你批准',
    done: '对话保留',
    steps: [
      ['18:02', '在电脑上提需求', '让 Linux 服务器上的 Claude Code「修复重复下单」。'],
      ['18:05', '出门', '关掉 QingCode。Agent 继续读代码、改文件、跑测试。'],
      ['18:20', '在手机上批准', 'Agent 运行命令前来问你，直接在审批卡片上答复。'],
      ['18:26', '查看结果', '在手机上看回复，或者回到电脑前核对完整差异。'],
    ],
  },
  phone: {
    title: '所有机器，<wbr>点一下就切换',
    text: '把电脑和服务器加入同一个账户。在 Android 屏幕顶部选一台机器，就能看到它的对话和项目。',
    link: '对比电脑版和手机版功能',
    linkNote: '',
    reel: '手机截图',
    shots: [
      ['hub-devices', '看看哪些机器在线', '手机上的「我的设备」，显示五台机器的在线状态和连接线路'],
      ['hub-sessions', '打开 dev-linux 上的对话', '手机上按项目分组显示 dev-linux 的对话'],
      ['hub-projects', '切到 Win-PC', '手机顶部选中 Win-PC，下方是这台电脑的六个项目'],
    ],
  },
  features: {
    title: '开发要用的，<wbr>都在对话旁边',
    alt: '深色主题下，Codex 为商品搜索增加防抖，右侧显示代码差异',
    list: [
      ['diff', '文件与差异', '浏览、搜索和编辑文件。在改动行上写批注，直接发回给 Agent。'],
      ['branch', 'Git', '提交、切换分支、处理冲突，也可以给任务单独开一个 worktree。'],
      ['terminal', '终端', '多标签终端，断线后可接回。选中输出就能加入对话。'],
      ['globe', '网页预览', '打开开发服务器页面，SSH 主机上的也可以。标注页面元素后发给 Agent。'],
      ['play', '运行配置', '用 <code>.qingcode/run.json</code> 一键启动或停止一组服务。'],
      ['clock', '定时任务', '每天、工作日或每周，在指定机器上运行提示词。'],
      ['queue', '消息排队', 'Agent 忙时先排好后续消息，也可以引导当前轮次或打断它。'],
      ['shield', '审批', '逐条决定是否放行，或为对话预先选好访问模式。'],
    ],
  },
  hub: {
    title: '按你的网络<wbr>选择连接方式',
    text: '远端环境由 QingCode 部署。Windows 主机和 Linux 主机使用同一套功能。',
    routes: [
      ['SSH', '用密码、私钥或 ssh-agent 登录。确认主机指纹后，QingCode 自动部署远端 server。'],
      ['TLS', '桌面版直接连接目标机，不经过 SSH。'],
      ['配对', '手机扫码，连接一台电脑。'],
      ['Hub', `通过<a href="${repo}/blob/master/apps/hub/README.md">自己部署的中转服务</a>访问所有机器。公网访问仍在验收中。`],
    ],
    promptTitle: '没有公网 IP？<wbr>让 AI\u00a0助手<wbr>帮你配置 Hub',
    promptText: '有一台常开的 Linux 主机，就能用 Cloudflare 免费版连接 Android 手机。把提示词交给能操作本机 Chrome 和这台主机的 AI 助手。',
    promptLabel: 'Cloudflare 配置提示词',
    copy: '复制提示词',
    copied: '已复制',
    copyFailed: '已选中，请手动复制',
    // Keep in sync with the text block in apps/hub/cloudflare.md. The site test compares them.
    prompt: `请使用本机已登录 Cloudflare 的 Chrome 浏览器，帮我完成 QingCode Hub
免费远程访问配置，让 Android 手机在外网也能连接电脑。

项目仓库 https://github.com/Fracizz/QingCode
先读 Hub 部署说明 https://github.com/Fracizz/QingCode/blob/master/apps/hub/README.md
安装包优先从当地可信镜像下载，并按官方发行版的校验清单核对。镜像缺包时使用 https://github.com/Fracizz/QingCode/releases/latest
Cloudflare 私网路由指南 https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/connect-cidr/

1. 检查常开的 Linux 主机，复用已有 Hub。若尚未安装，按上述来源选择
   对应版本的 Hub 部署包，用固定内网 IPv4 和 TCP 16003 部署。
2. 在 Chrome 中打开 dash.cloudflare.com，使用 Zero Trust 免费版。
   在 Hub 主机上运行 cloudflared，为 Hub 的内网 IP 添加 /32 私网路由。
3. 允许我的邮箱注册设备，为手机配置 Traffic and DNS 模式，
   在 Split Tunnels 的 Include 列表中加入同一个 /32 地址。
4. 检查 Hub 和隧道是否在线。告诉我团队名，给我一条在私有终端生成
   普通用户登录码的命令，再指导我用 Cloudflare One Agent 登录，
   在 QingCode 扫码配对，关闭 Wi-Fi 验证连接。

如果无法确定目标主机或 Cloudflare 账号，先问我。
不要开通付费服务、开放公网端口或覆盖现有配置。
不要在对话中输出密码、令牌或登录码。`,
  },
  start: {
    title: '快速开始',
    steps: [
      ['安装桌面版', '<a href="#download">下载 QingCode</a>，支持 Windows、macOS 和 Linux。电脑上无需安装 Node.js。'],
      ['登录 Agent', '在项目所在的机器上安装 Claude Code、Codex 或 pi，<a href="#agents">用它自己的程序登录</a>。'],
      ['打开项目', '点击「工作区」旁的 <b>＋</b>，选择主机和目录。远程机器在「设置 → 连接」中添加。'],
      ['发送第一条消息', '按 <kbd>Ctrl</kbd> <kbd>N</kbd>，选好 Agent、模型和访问模式，说出你的需求。'],
    ],
  },
  faq: {
    title: '常见问题',
    list: [
      ['代码和凭据会传到哪里？', '代码留在项目所在的机器上。Agent 在那台机器上运行，自己连接模型提供方，QingCode 不经手模型请求。日志也不会输出 token、密码或私钥。'],
      ['电脑必须一直开着吗？', '只有手机通过这台电脑中转时才需要。服务器在 Hub 账户中在线时，Android 可以直接访问它，电脑关机也不影响。如果手机配对的是桌面版，请保持那台电脑和 QingCode 运行。'],
      ['iPhone 能用吗？', `可以使用<a href="${repo}/blob/master/docs/web.md">手机网页版</a>。安装包目前只有 Android 版。`],
      ['远程主机需要准备什么？', '一个 SSH 账号，以及你要用的 Agent。主机上有 Node.js 18 或更高版本时直接复用，没有就在 <code>~/.qingcode-next/runtimes/</code> 放一份专用运行时，不改动系统 Node、PATH 和 Shell 配置。'],
      ['各个 Agent 的功能都一样吗？', `不完全一样，具体见 <a href="${repo}/blob/master/docs/agent-capabilities.md">Agent 能力矩阵</a>。`],
      ['macOS 首次打开为什么被拦截？', 'macOS 安装包采用临时签名，首次打开时可能被 Gatekeeper 拦截。你可以用发布页附带的校验文件核对安装包。'],
      ['还在用 v0.1 旧版，可以升级吗？', '可以。Windows 安装器会覆盖旧版并保留数据，启动后提示导入原有的连接和项目。Android 直接覆盖安装新 APK。'],
    ],
    more: '阅读完整帮助文档',
  },
  download: {
    title: '下载 QingCode',
    text: '先安装桌面版，再连接手机。',
    notes: '更新日志',
    apple: 'Apple 芯片',
    help: `电脑无法联网，且 SSH 主机没有 Node.js 时，请在 <a href="${repo}/releases/latest">GitHub Releases</a> 选择文件名带 <code>-offline</code> 的集成版。也可以使用<a href="${repo}/blob/master/README.zh-CN.md#下载源">当地可信镜像</a>。每个版本都附带校验文件。`,
  },
  footer: { issues: '问题反馈', web: '网页版说明', webUrl: `${repo}/blob/master/docs/web.md` },
  dialog: { label: '截图大图', original: '查看原图', close: '关闭' },
  other: { path: '/', lang: 'en', name: 'English', label: 'Switch to English' },
}
