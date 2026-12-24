<p align="center">
  <img src="./branding/icon.svg" alt="QingCode" width="96" />
</p>

<h1 align="center">QingCode</h1>

<p align="center"><b>在本机、SSH 和 Windows 目标机上驾驶 Codex、Claude、pi，离开电脑后用手机接着同一个对话。</b></p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><strong>下载</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="./帮助文档.md"><strong>帮助文档</strong></a> ·
  <a href="./docs/client-capabilities.md">电脑版与手机版能力</a> ·
  <a href="./docs/agent-capabilities.md">Agent 能力矩阵</a> ·
  <a href="./docs/roadmap.md">路线图</a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="最新版本" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/downloads/Fracizz/QingCode/total?label=%E6%80%BB%E4%B8%8B%E8%BD%BD%E9%87%8F&labelColor=333333&color=4ECDB5" alt="总下载量（含旧版）" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="支持平台" />
</p>

## 为什么开发 QingCode？

我们的项目分散在 Windows 电脑和 Linux 服务器上，有些只能从内网访问。我们希望**项目留在原来的机器上，人走到哪儿都能接着做**。比如，出门前让 Claude Code 在服务器上跑测试，路上用手机查看输出、处理审批，回到电脑前继续同一个会话。

Codex 官方客户端、T3 Code、Orca 和 Paseo 都给了我们启发。我们开发 QingCode，是为了在一个工作台里通过 SSH 管理多台机器上的 Codex、Claude Code 和 pi，也能按需自建远程访问服务。

### Claude 的三种对话模式

Claude 默认使用 SDK 对话，也可以改用为终端界面（TUI）适配的终端聊天，或直接使用原终端。在「设置 → 智能体 → Claude 对话模式」中按主机选择，手机沿用电脑的设置。

| 模式 | 适合的场景 |
|---|---|
| **SDK**（默认） | 通过官方 Agent SDK 提供结构化对话，支持侧聊和审批卡片，用法与 Codex 对话一致 |
| **终端聊天** | 为官方 CLI 的终端界面提供聊天视图。聊天、终端和双窗共用一个会话，可以随时切换 |
| **终端** | 直接使用官方 CLI 的原始界面 |

切换模式不会中断已打开的终端。三种模式都运行你在目标机上安装并登录的 Claude Code，审批由你决定，QingCode 不读取或保存登录凭据。

**额度消耗**：在[我们的实测](./docs/claude-usage.md)中，SDK 使用默认标签时，消耗 5 小时订阅额度的速度约为官方 CLI 的 2 倍。QingCode 在 SDK 请求中如实标明自己的名称 `qingcode`，实测消耗与 CLI 基本持平。Anthropic 没有公布相关计量规则，结果以后可能变化。

## 功能概览

- **对话优先**：Codex、Claude、pi 的对话放在同一个工作台里，支持流式回复、审批、提问、计划、子代理、后台任务、引导与排队。
- **哪台机器都一样**：本机、SSH 主机和 TLS 直连目标运行同一份 server。Windows 目标和 Linux 目标使用同一套功能。
- **断线不丢对话**：对话和终端由目标机上的常驻 daemon 托管。关闭窗口或网络中断后，Agent 继续运行，重连时接回原对话。
- **手机接着用**：Android 端通过已配对的电脑访问目标，可以直连，也可以走自行部署的 [QingCode Hub](./apps/hub/README.md)。手机上可以查看进度、回复审批、继续发送消息和打开终端。
- **浏览器也能用**：iPhone 可打开手机网页版。另一台电脑经你授权后，可在浏览器中使用桌面界面，见[网页版说明](./docs/web.md)。
- **够用的开发闭环**：文件树与编辑、差异、Git 面板、多标签终端、运行配置和定时任务都在同一个窗口。
- **只用官方程序**：QingCode 驱动用户在目标机上安装并预先完成认证的 Claude、Codex 或 pi 官方程序。QingCode 不内置模型，也不代理请求。审批由用户完成。

## 快速开始

1. 在[发布页](https://github.com/Fracizz/QingCode/releases)下载适合当前电脑的版本，文件说明见[获取应用](#获取应用)。
2. 在目标机安装官方 Agent 并完成认证。Codex 运行 `codex login`，Claude 在官方 `claude` 中运行 `/login`，pi 按官方方式配置提供方。
3. 打开 QingCode。桌面版会用自带的 Node.js 启动本机服务，无需另外安装 Node.js。远程机器可在侧栏或「设置 → 远程连接」中添加。
4. 点击侧栏「工作区」右侧的 **新增项目（＋）**，选择主机和项目目录。首次打开时确认是否信任该项目。
5. 按 `Ctrl+N` 新建对话，在输入框选择 Agent、模型和访问模式后发送消息。
6. 需要在手机上继续时，到「设置 → 远程访问」启用网关，用 Android 端扫码配对。手机无法直接访问电脑时，见[通过自托管 Hub 连接](./帮助文档.md#通过自托管-hub-连接)。

从旧版 QingCode 升级见[从旧版迁移](#从旧版迁移)。

## 界面截图

### Windows 桌面端

[![Claude 正在远程服务器的项目里运行测试，右侧列出本轮改动的文件和验证结果](./docs/screenshots/windows-claude.zh-CN.png)](./docs/screenshots/windows-claude.zh-CN.png)

[![在 Codex 对话中附上截图提出修改](./docs/screenshots/windows-codex.zh-CN.png)](./docs/screenshots/windows-codex.zh-CN.png)

### 手机端

[![手机端的连接、对话、项目和用量四个页面](./docs/screenshots/mobile-overview.zh-CN.png)](./docs/screenshots/mobile-overview.zh-CN.png)

截图均为开发预览中的演示数据。

## 核心能力

| 能力 | 说明 |
|---|---|
| 多 Agent 对话 | 新建、恢复、分页历史、重命名、归档、分支和编辑重发。可按目标设置新对话的默认 Agent |
| Claude 对话模式 | 默认使用 SDK 对话，可按主机改用终端聊天或原终端。终端聊天提供聊天、终端和双窗视图，电脑和手机内容同步 |
| 运行中交互 | 运行中发送默认排队，也可以改为引导或打断后发送。排队消息可编辑、拖动排序，并在重启后保留 |
| 审批与访问模式 | 提供「请求批准」「替我批准」「完全访问」三档。Agent 的提问和 MCP 请求以卡片形式交给用户处理 |
| 模型与用量 | 模型和推理强度按 Agent 与目标提供选项，显示上下文占用、账号额度和工具调用摘要，支持手动压缩 |
| 远程目标 | SSH 支持密码、私钥和 ssh-agent，首次连接确认主机指纹，并自动部署和拉起远端 server。TLS 直连使用证书指纹固定和按客户端授权 |
| 项目管理 | 可把同一父目录下的多个仓库归为项目组，为项目附加同一主机上的其他目录，并导入本机 Codex 和 Cursor 用过的项目 |
| 文件与 Git | 带 Git 状态的文件树、文件名和内容搜索、CodeMirror 编辑、冲突合并、差异视图，以及暂存、提交、分支和远端操作 |
| 终端 | daemon 托管的多标签终端，支持输出搜索、断线接回，可把选中输出加入对话草稿。Windows 目标可使用系统 ConPTY |
| 运行配置 | 兼容 `.qingcode/run.json`，可一键启动或停止一组服务 |
| 定时任务 | 按项目为 Codex、Claude、pi 设置每天、工作日或每周运行的提示词，调度在目标机执行。另支持 Codex 和 Claude 的额度预热，以及在 Codex 重置卡过期前自动使用 |
| 手机端 | 扫码配对，可保存多台电脑，支持直连和自托管 Hub。手机端支持对话、只读浏览和下载项目文件、终端、主题与字号设置 |
| 网页版 | 由桌面端提供，无需安装客户端。手机网页版适合 iPhone 等手机，完整工作台在电脑浏览器中提供桌面界面，需使用 HTTPS 并按设备授权。见[网页版说明](./docs/web.md) |
| 界面 | 深色、灰色、浅色三种主题，提供中英文界面、命令面板，以及设置的导入与导出 |

各 Agent 的具体支持范围见 [Agent 能力矩阵](docs/agent-capabilities.md)，两端差异见[电脑版与手机版能力对齐](docs/client-capabilities.md)。

## 获取应用

在 [GitHub Releases](https://github.com/Fracizz/QingCode/releases) 选择 Electron 版，并下载适合当前平台的文件。

| 平台 | 文件 |
|---|---|
| Windows x64 | `*-x64.exe`（安装包） |
| Android 8.0+ | `*-android.apk`，需配合运行中的桌面端使用 |
| Linux x64 | `*-linux-x64.tar.gz`，解压后运行 `qingcode` |
| macOS Apple Silicon | `*-macos-arm64.dmg` |
| macOS Intel | `*-macos-x64.dmg` |
| QingCode Hub 服务端（可选） | `*-hub-linux-x64.tar.gz` 或 `*-hub-linux-arm64.tar.gz`，见 [Hub 部署说明](./apps/hub/README.md) |
| 校验 | `SHA256SUMS-<版本>.txt` |

- Beta 版以预发行发布。Windows 和 Android 可使用[应用内更新](#应用内更新)，Linux 和 macOS 从发布页下载新版。
- APK 也可从 [Gitee 镜像](https://gitee.com/FrancizTest_admin/qing-code/releases)下载。镜像上的 Windows 安装包是供应用内更新使用的分片，手动下载请用 GitHub 上的完整安装包。
- Android 版未上架应用商店，使用同一发布签名覆盖安装更新。
- 在限制用户命名空间的 Ubuntu 上，需要为 `qingcode` 可执行文件配置 AppArmor 规则。参见 [Ubuntu 说明](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions)。
- macOS 安装包采用临时签名，首次打开时可能被 Gatekeeper 拦截。

### 应用内更新

Windows 和 Android 默认开启启动检查和定期检查。可在「设置 → 软件更新」中分别关闭，定期检查可选每天（默认）、每三天或每周。两项合计每 24 小时最多自动检查一次。仍可在 Windows 的「关于」或 Android 的「关于与更新」中手动检查。正式版接收正式更新，Beta 版可接收更新的 Beta 或正式版。

同一版本在 GitHub 和 Gitee 都可下载时，可自行选择来源，下载中也能改选。下载并校验后，Windows 用户可选择「安装并重启」，Android 用户可在系统提示中确认安装。

## 使用前提

- 桌面端：Windows x64、Linux x64、macOS Apple Silicon 或 Intel。
- 目标机：本机使用桌面版自带的运行环境。SSH 连接时，QingCode 优先复用远端可运行的 Node.js 18 或更高版本，也能离线推送随安装包附带的兼容运行时。两者都不可用时，连接界面会给出远端安装命令。
- Agent：在目标机安装官方 `codex`、`claude` 或 `pi`，并在官方程序中完成登录或提供方配置。
- 手机端：Android 8.0 及以上，并且能通过局域网、Tailscale、端口转发或自托管 QingCode Hub 访问运行中的电脑。Hub 公网访问仍在验收中。

在桌面端点击左侧栏底部的问号图标，可选择在默认浏览器中查看[在线帮助文档](./帮助文档.md)、[反馈 Bug](https://github.com/Fracizz/QingCode/issues/new)或[访问 GitHub](https://github.com/Fracizz/QingCode)。

## 从旧版迁移

旧版 QingCode 基于 Tauri 和 Rust，以多项目终端工作台为中心。它已归档到 [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) 分支，最后的稳定版为 v0.1.23，之后不再更新。QingCode 以 Agent 对话为中心重新实现，SSH 远程、终端、运行配置和手机连接在新架构中继续提供。

- Windows：安装器检测到旧版时直接覆盖安装，并保留旧版数据。启动时会自动检测旧版的连接与项目，并在侧栏底部提示导入，导入完成或选择「不再提示」后不再显示。
- Android：沿用包名 `com.qingcode.companion`，可直接覆盖安装旧版 APK。

## 合规边界

QingCode 是用户在目标机上安装并预先完成认证的官方 Agent 的界面。它不读取或保存 Agent 凭据，不冒充官方客户端，不调用私有接口，也不替用户做审批决定。日志不会输出 token、密码或私钥。具体条款见 [Agent 适配规范](docs/agent-adapters.md)。

## 技术栈

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2。目标机 server 只使用 Node 内置模块。Android 端由 Java 原生外壳加 WebView 组成。QingCode Hub 使用 Go 编写，只依赖标准库。

## 开源致谢

感谢这些项目的维护者和贡献者分享开源成果、提供公开接口，让 QingCode 得以借鉴设计、使用工具并接入编程 Agent。

- QingCode 的功能与交互设计参考了 [Orca](https://github.com/stablyai/orca) 和 [Paseo](https://github.com/getpaseo/paseo)。
- 桌面端和移动端遵循统一的界面设计原则，移动端也参考了 Android 的 [Material Design 3 指南](https://developer.android.com/design/ui/mobile/guides/components/material-overview)。
- 目标机的历史用量页面支持读取 [ccusage](https://github.com/ccusage/ccusage) 生成的逐日报表。
- 开发联调时使用 [magpie](https://github.com/yetone/magpie) 为 Codex、Claude 和 pi 接入同一测试模型，验证三种 Agent 的对话功能。
- QingCode 通过开源编程 Agent pi 的官方 RPC 模式接入会话。[pi 源码](https://github.com/earendil-works/pi) · [RPC 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- 感谢 Anthropic 提供公开的 Agent SDK 和 CLI 接口，供 QingCode 接入 Claude Code。[Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
- 感谢 OpenAI 开源 Codex CLI 并提供公开的 App Server 协议，供 QingCode 接入 Codex 会话。[Codex CLI 源码](https://github.com/openai/codex) · [App Server 文档](https://learn.chatgpt.com/docs/app-server)
