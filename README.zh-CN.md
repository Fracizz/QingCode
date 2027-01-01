<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./branding/icon-dark-512.png" />
    <img src="./branding/icon-512.png" alt="QingCode" width="96" height="96" />
  </picture>
</p>

<h1 align="center">QingCode</h1>

<p align="center"><b>在你的任何一台机器上运行 Codex、Claude Code 和 pi，离开电脑后用手机接着同一个对话。</b></p>

<p align="center">
  <a href="#下载源"><strong>下载</strong></a> ·
  <a href="https://qingcode.pages.dev/zh/">官网</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#功能">功能</a> ·
  <a href="./帮助文档.md">帮助文档</a> ·
  <a href="https://github.com/Fracizz/QingCode/issues">问题反馈</a>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/stargazers"><img src="https://img.shields.io/github/stars/Fracizz/QingCode?style=flat&label=stars&labelColor=333333&color=4ECDB5" alt="GitHub Star 数" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="最新版本" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/downloads/Fracizz/QingCode/total?label=%E6%80%BB%E4%B8%8B%E8%BD%BD%E9%87%8F&labelColor=333333&color=4ECDB5" alt="总下载量（含旧版）" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="支持平台" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <b>简体中文</b>
</p>

QingCode 把本机和远程服务器上的项目放在同一个窗口里。代码和 Agent 留在项目所在的机器上，换到手机也能继续原来的对话。

**在电脑上排查重复下单。** 网慢时，连点两次「提交订单」会生成两笔订单。让 Claude Code 在 `dev-linux` 上复现问题，展开工作过程查看失败的测试，对照右侧的代码差异检查修复。

<p align="center">
  <a href="./docs/screenshots/windows-claude.zh-CN.png"><img src="./docs/screenshots/windows-claude.zh-CN.png" width="100%" alt="Claude Code 对话显示测试失败、每轮耗时和 tok/s，右侧为结算按钮和测试的代码差异" /></a>
  <br /><sub>每轮对话显示耗时和输出速度（tok/s）。查看 4K 原图 · <a href="./docs/screenshots/windows-claude.zh-CN.png">Claude Code 浅色界面</a> · <a href="./docs/screenshots/windows-codex.zh-CN.png">Codex 深色界面</a></sub>
</p>

**在手机顶部切换设备。** 把电脑和服务器加入[同一个 Hub 账户](./帮助文档.md#用一个账户连接所有设备)。打开 Android 的「我的设备」查看哪些机器在线，点 `dev-linux` 找到「修复重复下单」对话。要看另一台电脑的项目，点顶部的 `Win-PC` 即可切换。

<p align="center">
  <a href="./docs/screenshots/hub-devices.zh-CN.png"><img src="./docs/screenshots/hub-devices.zh-CN.png" width="32%" alt="我的设备显示五台机器的在线状态、直连和 Hub 线路" /></a>
  <a href="./docs/screenshots/hub-sessions.zh-CN.png"><img src="./docs/screenshots/hub-sessions.zh-CN.png" width="32%" alt="对话页顶部选中 dev-linux，显示 Hub 线路和 shop-web 的对话" /></a>
  <a href="./docs/screenshots/hub-projects.zh-CN.png"><img src="./docs/screenshots/hub-projects.zh-CN.png" width="32%" alt="项目页顶部切到 Win-PC，列出这台电脑上的六个项目" /></a>
  <br /><sub>点击手机截图查看 2512 × 5520 原图。设备、项目、对话和速度读数均为演示数据。</sub>
</p>

## 为什么用 QingCode

- **所有机器在一个窗口里。** 支持本机、SSH 和 TLS 直连。远端环境由 QingCode 部署，Windows 主机和 Linux 主机使用同一套功能。
- **人离开，Agent 继续跑。** 对话和终端运行在目标机上。关闭窗口或网络中断后，重新连接就能接回原对话。
- **手机接着用。** 在 Android 应用或手机浏览器里查看进度、处理审批、发送消息和打开终端。
- **用你自己的 Agent 和账号。** QingCode 运行你安装并登录的官方程序，不内置模型，不代理模型请求，也不读取或保存 Agent 凭据。
- **远程访问可以自建。** 手机可以直连电脑，也可以走你自己服务器上的 [QingCode Hub](./apps/hub/README.md)。
- **开发要用的都在旁边。** 文件、差异、Git、终端、网页预览、运行配置和定时任务与对话在同一个窗口。

## 快速开始

### 1. 下载桌面版

优先从[当地可信发布镜像](#下载源)下载适合你平台的最新正式版。

| 平台 | 文件 |
|---|---|
| Windows x64 | `*-x64.exe` |
| macOS Apple 芯片 | `*-macos-arm64.dmg` |
| macOS Intel | `*-macos-x64.dmg` |
| Linux x64 | `*-linux-x64.tar.gz`，解压后运行 `qingcode` |
| Android 8.0+ | `*-android.apk`，可连接配对电脑或同一账户下的在线设备 |

通常选表中的标准版。如果电脑无法联网，且要连接没有 Node.js 的 Windows x64 或 Linux x64（glibc）SSH 主机，请在正式版中选文件名带 `-offline` 的集成版。两种版本都无需在电脑上另装 Node.js。Gatekeeper、Ubuntu 和文件校验见[安装说明](#安装说明)。

### 2. 登录 Agent

在项目所在的机器上至少安装一个 Agent，并用它自己的程序登录。通过 npm 安装时，优先选择适合目标机网络的可信源。如果 npmmirror 适合目标机，可在「设置 → 智能体 → Agent 安装源」选择「npm 镜像」。QingCode 初始使用 npm 官方源，确认框会显示实际使用的源。

QingCode 通过 Codex CLI 对话。只装了 Codex 桌面版时，通常还要单独安装 CLI，两者可以共存。可在「设置 → 智能体」安装，Windows 上没有 npm 时可改用 OpenAI 官方脚本。

| Agent | 登录方式 |
|---|---|
| [Codex](https://github.com/openai/codex) | 运行 `codex login` |
| [Claude Code](https://code.claude.com/docs/en/overview) | 运行 `claude`，然后输入 `/login` |
| [pi](https://github.com/earendil-works/pi) | 在 pi 中配置提供方 |

### 3. 开始对话

1. 点击侧栏「工作区」右侧的 **＋**，选择主机和项目目录。远程机器在「设置 → 连接」中添加。
2. 按 `Ctrl+N` 新建对话，选好 Agent、模型和访问模式后发送消息。

### 4. 连接手机（可选）

在电脑的「设置 → 远程访问 → 我的设备」登录 Hub，点「添加手机」，用 Android 扫码。也可以在「直连访问」启用网关，单独配对电脑。iPhone 可使用[手机网页版](./docs/web.md)。手机无法直接访问电脑时，可[通过自托管 Hub 连接](./帮助文档.md#通过自托管-hub-连接)。Hub 公网访问仍在验收中。

## 功能

| 类别 | 能做什么 |
|---|---|
| **对话** | 恢复、搜索、重命名、归档和分支，也可以编辑消息后重发。运行时可查看计划、子代理和后台任务 |
| **运行中发送** | 消息可以排队、引导当前轮次，或打断后发送。排队消息可编辑和调整顺序，重启后仍保留 |
| **审批** | 可选「请求批准」「替我批准」「完全访问」。Agent 的提问和 MCP 请求以卡片显示 |
| **模型与用量** | 切换模型和推理强度，查看上下文占用和账号额度，对话过长时可手动压缩 |
| **远程主机** | 支持密码、私钥和 ssh-agent。确认主机指纹后，自动部署并启动远端 server |
| **文件与 Git** | 浏览、搜索和编辑文件，查看差异并在改动行上批注，处理冲突、提交、切换分支，以及使用独立的 worktree |
| **终端** | 多标签终端，断线后可接回，支持搜索输出，也能把选中内容加入对话 |
| **网页预览** | 打开开发服务器页面，包括 SSH 主机上的服务，标注页面元素后发给 Agent |
| **运行配置** | 用 `.qingcode/run.json` 一键启动或停止一组服务 |
| **定时任务** | 每天、工作日或每周在目标机上运行提示词 |
| **网页版** | 手机可用手机网页版，另一台电脑可在浏览器里使用完整的桌面界面。见[网页版说明](./docs/web.md) |
| **界面** | 深色、灰色、浅色三种主题，中英文界面和命令面板 |

不同 Agent 和设备支持的功能有差异，详见 [Agent 能力矩阵](./docs/agent-capabilities.md)和[电脑版与手机版能力对齐](./docs/client-capabilities.md)。

### Claude 的三种对话模式

在「设置 → 智能体 → Claude 对话模式」中按主机选择，手机沿用同一设置。

| 模式 | 特点 |
|---|---|
| **SDK**（默认） | 通过官方 Agent SDK 提供结构化对话，支持侧聊和审批卡片 |
| **终端聊天** | 官方 CLI 的聊天视图，同一个会话可在聊天、终端和双窗之间切换 |
| **终端** | 官方 CLI 的原始界面 |

三种模式都能使用项目或用户 `.agents/skills` 中的技能，以 `/agents:技能名` 调用，与 Codex、pi 共用一份。需要 Claude Code 2.1.356 或更高版本。

## 工作原理

```mermaid
flowchart LR
  phone["Android 应用"] -->|"同一账户，直连或经 Hub"| remote["Linux 或 Windows 主机"]
  phone -->|"配对"| desktop["QingCode 桌面版"]
  web["手机浏览器"] --> desktop
  desktop --> local["本机"]
  desktop -->|"SSH 或 TLS"| remote
  local --> a1["Codex · Claude Code · pi"]
  remote --> a2["Codex · Claude Code · pi"]
```

每台目标机运行同一份轻量的 QingCode server，由它启动官方 Agent，并让对话和终端保持运行。Android 可直接访问同一账户下的在线设备，创建账户的电脑可以关机。通过配对电脑中转时，需保持那台电脑和 QingCode 运行。

审批由你决定，可以逐条处理，也可以通过访问模式预先设定。QingCode 只使用公开接口，日志不会输出 token、密码或私钥。具体条款见 [Agent 适配规范](./docs/agent-adapters.md)。

## 下载源

优先使用本地网络或所在地区的可信发布镜像。按相同的发行标签、平台和安装类型选择文件，并用官方发行版的 `SHA256SUMS-<版本>.txt` 校验。没有可用镜像、镜像未同步或缺少文件时，使用 [GitHub Releases](https://github.com/Fracizz/QingCode/releases/latest)。配置了 Gitee 镜像的构建可从该镜像获取 Windows 标准版和 Android APK。官方发布页还提供 macOS、Linux、集成版和 Hub 部署包。

## 安装说明

- **macOS：** 安装包采用临时签名，首次打开时可能被 Gatekeeper 拦截。
- **Ubuntu：** 如果系统限制非特权用户命名空间，需要为 `qingcode` 可执行文件配置 AppArmor 规则，见 [Ubuntu 说明](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions)。
- **SSH 主机：** 优先复用主机上的 Node.js 18 或更高版本。缺少时，电脑版自动准备 QingCode 专用运行时，仅写入远端用户的 `~/.qingcode-next/runtimes/`，不修改系统 Node、PATH 或 Shell 配置。终端、项目及 Agent 使用用户自己的开发环境。标准版由电脑按需从 GitHub 归档下载运行时，失败时改用 Node.js 官网，校验通过后缓存。集成版额外内置 Windows x64 和 Linux x64（glibc）运行时，其他平台与标准版相同。两种版本共用远端缓存，远端无需联网。完全离线时，可按连接提示把指定版本的官方压缩包原样放入电脑应用数据目录下的 `node-runtime/`。
- **远端 Server 更新**　带发布公钥的 Server 启用 TLS 直连或账户节点后，会定期检查 GitHub 正式版。连接新版桌面端时也会检查更新。目标机无法联网时，桌面端可经 TLS 或 Hub 补传签名包。Server 在空闲时切换，启动失败会尝试恢复旧版。旧主机首次启用此功能需通过本机或 SSH 安装一次带公钥的版本。
- **Hub 服务端：** 下载 `*-hub-linux-x64.tar.gz` 或 `*-hub-linux-arm64.tar.gz`，按 [Hub 部署说明](./apps/hub/README.md)操作。
- **文件校验：** 每个版本都附带 `SHA256SUMS-<版本>.txt`。

<details>
<summary><b>更新</b></summary>

<br />

Windows 和 Android 默认在每次启动时检查更新，运行期间每 6 小时检查一次。自动检查失败时，15 分钟后仅重试一次。设置中可查看上次检查时间、结果及下次检查时间。可在设置的「软件更新」中分别关闭或调整间隔。更新窗口提供适合当前网络的镜像时，优先选择该镜像，下载中也能改选。更新经你确认后才会安装。

正式版接收正式更新，Beta 版可接收更新的 Beta 或正式版。Windows 应用内更新保留安装类型，集成版只从 GitHub 获取正式版更新。macOS 和 Linux 请按[下载源说明](#下载源)获取新版。

</details>

<details>
<summary><b>从旧版 QingCode（v0.1.x）升级</b></summary>

<br />

旧版 QingCode 是用 Tauri 和 Rust 开发的终端工作台，最后的稳定版为 v0.1.23，代码归档在 [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) 分支。

- **Windows：** 安装器会覆盖旧版并保留数据。启动后，QingCode 会提示导入旧版的连接和项目。
- **Android：** APK 可直接覆盖安装旧版。

</details>

## 文档

- [帮助文档](./帮助文档.md)，含[快捷键](./帮助文档.md#快捷键)和[常见问题](./帮助文档.md#常见问题)
- [网页版说明](./docs/web.md)
- [Hub 部署说明](./apps/hub/README.md)
- [用 Cloudflare 免费连接 Hub（Android，无需公网 IP）](./apps/hub/cloudflare.md)
- [Agent 能力矩阵](./docs/agent-capabilities.md)和[电脑版与手机版能力对齐](./docs/client-capabilities.md)
- [路线图](./docs/roadmap.md)

遇到 Bug 或有想法，欢迎[提交 Issue](https://github.com/Fracizz/QingCode/issues/new)。

## 从源码构建

需要 Node.js 22.12 或更高版本，以及 pnpm 11。

下载依赖时优先使用当前网络可用的可信 npm 镜像。在构建终端中将 `pnpm_config_registry` 设为镜像地址后，再执行 `pnpm install`。Electron 二进制单独下载，可将 `ELECTRON_MIRROR` 设为提供所需 Electron 版本的镜像地址。未设置这些变量时，命令使用 pnpm 已配置的 registry 和 Electron 官方下载源。

```bash
git clone https://github.com/Fracizz/QingCode.git
cd QingCode
pnpm install
pnpm --filter @qn/desktop exec install-electron   # 下载 Electron 二进制
pnpm dev      # 构建 server 并启动桌面版
pnpm check    # 类型检查和测试
```

| 路径 | 内容 |
|---|---|
| `apps/desktop` | Electron 桌面版（React、TypeScript） |
| `apps/mobile` | 手机网页版和 Android 外壳 |
| `apps/hub` | 自托管 Hub，使用 Go 编写 |
| [`apps/website`](./apps/website/) | QingCode 官网，使用静态 HTML、CSS 和 JavaScript |
| `packages/server` | 运行在每台目标机上的 server |
| `packages/codex-client` | 桌面与手机共用的对话逻辑 |
| `packages/protocol` | 应用与 server 之间的消息类型 |

## 致谢

- [Orca](https://github.com/stablyai/orca)、[Paseo](https://github.com/getpaseo/paseo)、[T3 Code](https://github.com/pingdotgg/t3code) 和 Codex 官方客户端，为 QingCode 的功能与交互提供了启发。
- QingCode 通过 [Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) 与 [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)，以及 [pi 的 RPC 模式](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)接入 Agent。
- 历史用量可读取 [ccusage](https://github.com/ccusage/ccusage) 生成的报表。
- 移动端界面参考了 Android 的 [Material Design 3 指南](https://developer.android.com/design/ui/mobile/guides/components/material-overview)。
