<p align="center">
  <img src="./branding/icon.svg" alt="QingCode Next" width="96" />
</p>

<h1 align="center">QingCode Next</h1>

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
  <a href="./README.en.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="最新版本" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="支持平台" />
</p>

- **对话优先**：Codex、Claude、pi 的对话放在同一个工作台里，支持流式回复、审批、提问、计划、子代理、后台任务、引导与排队。
- **哪台机器都一样**：本机、SSH 主机和 TLS 直连目标运行同一份 server。Windows 目标和 Linux 目标使用同一套功能。
- **断线不丢对话**：对话和终端由目标机上的常驻 daemon 托管。关闭窗口或网络中断后，Agent 继续运行，重连时接回原对话。
- **手机接着用**：Android 端通过已配对的电脑访问目标，可以查看进度、回复审批、继续发送消息和打开终端。
- **够用的开发闭环**：文件树与编辑、差异、Git 面板、多标签终端、运行配置和定时任务都在同一个窗口。
- **只用官方程序**：QingCode Next 驱动用户在目标机上安装并预先完成认证的 Claude、Codex 或 pi 官方程序。QingCode Next 不内置模型，也不代理请求。审批由用户完成。

## 快速开始

1. 在[发布页](https://github.com/Fracizz/QingCode/releases)下载适合当前电脑的版本，文件说明见[获取应用](#获取应用)。
2. 在目标机安装官方 Agent 并完成认证。Codex 运行 `codex login`，Claude 在官方 `claude` 中运行 `/login`，pi 按官方方式配置提供方。
3. 打开 QingCode Next。桌面版会用自带的 Node.js 启动本机服务，无需另外安装 Node.js。远程机器可在侧栏或「设置 → 连接」中添加。
4. 点击侧栏「工作区」右侧的 **新增项目（＋）**，选择主机和项目目录。首次打开时确认是否信任该项目。
5. 按 `Ctrl+N` 新建对话，在输入框选择 Agent、模型和访问模式后发送消息。
6. 需要在手机上继续时，到「设置 → 手机连接」启用网关，用 Android 端扫码配对。

从旧版 QingCode 升级见[从旧版迁移](#从旧版迁移)。

## 界面截图

### Windows 桌面端

[![Windows 全屏工作台，显示会话列表、对话和项目文件树](./docs/screenshots/windows-workspace.png)](./docs/screenshots/windows-workspace.png)

### 手机端

<p align="center">
  <a href="./docs/screenshots/mobile-chat.png"><img src="./docs/screenshots/mobile-chat.png" alt="手机端打开同一条对话" width="320" /></a>
</p>

截图使用开发环境中的演示会话。手机图为手机版界面的开发预览。

## 核心能力

| 能力 | 说明 |
|---|---|
| 多 Agent 对话 | 新建、恢复、分页历史、重命名、归档、分支和编辑重发。可按目标设置新对话的默认 Agent |
| 运行中交互 | 运行中发送默认排队，也可以改为引导或打断后发送。排队消息可编辑，并在重启后保留 |
| 审批与访问模式 | 提供「请求批准」「替我批准」「完全访问」三档。Agent 的提问和 MCP 请求以卡片形式交给用户处理 |
| 模型与用量 | 模型和推理强度按 Agent 与目标提供选项，显示上下文占用、账号额度和工具调用摘要，支持手动压缩 |
| 远程目标 | SSH 支持密码、私钥和 ssh-agent，首次连接确认主机指纹，并自动部署和拉起远端 server。TLS 直连使用证书指纹固定和按客户端授权 |
| 文件与 Git | 文件树、文件名和内容搜索、CodeMirror 编辑、冲突合并、差异视图，以及暂存、提交、分支和远端操作 |
| 终端 | daemon 托管的多标签终端，支持输出搜索、断线接回，可把选中输出加入对话草稿。Windows 目标可使用系统 ConPTY |
| 运行配置 | 兼容 `.qingcode/run.json`，可一键启动或停止一组服务 |
| 定时任务 | 按项目为 Codex、Claude、pi 设置每天、工作日或每周的计划，调度在目标机执行 |
| 手机端 | 扫码配对，可保存多台电脑。手机端支持对话、只读浏览和下载项目文件、终端、主题与字号设置 |
| 界面 | 深色、灰色、浅色三种主题，提供中英文界面和命令面板 |

各 Agent 的具体支持范围见 [Agent 能力矩阵](docs/agent-capabilities.md)，两端差异见[电脑版与手机版能力对齐](docs/client-capabilities.md)。

## 获取应用

在 [GitHub Releases](https://github.com/Fracizz/QingCode/releases) 下载标签以 `next-v` 开头的发行版。

| 平台 | 文件 |
|---|---|
| Windows x64 | `QingCode-Next-<版本>-x64.exe`（NSIS 安装包） |
| Android 8.0+ | `QingCode-Next-<版本>-android.apk`，需配合运行中的桌面端使用 |
| Linux x64 | `QingCode-Next-<版本>-linux-x64.tar.gz`，解压后运行 `qingcode` |
| macOS Apple Silicon | `QingCode-Next-<版本>-macos-arm64.dmg` |
| macOS Intel | `QingCode-Next-<版本>-macos-x64.dmg` |
| 校验 | `SHA256SUMS-<版本>.txt` |

- Beta 版以预发行发布。Windows 和 Android 可使用[应用内更新](#应用内更新)，Linux 和 macOS 从发布页下载新版。
- Android 版只通过 Releases 分发，使用同一发布签名覆盖安装更新。
- 在限制用户命名空间的 Ubuntu 上，需要为 `qingcode` 可执行文件配置 AppArmor 规则。参见 [Ubuntu 说明](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions)。
- macOS 安装包采用临时签名，首次打开时可能被 Gatekeeper 拦截。

## 使用前提

- 桌面端：Windows x64、Linux x64、macOS Apple Silicon 或 Intel。
- 目标机：本机使用桌面版自带的运行环境。SSH 连接时，QingCode 优先复用远端可运行的 Node.js 18 或更高版本，也能离线推送随安装包附带的兼容运行时。两者都不可用时，连接界面会给出远端安装命令。
- Agent：在目标机安装官方 `codex`、`claude` 或 `pi`，并在官方程序中完成登录或提供方配置。
- 手机端：Android 8.0 及以上，并且能通过局域网、Tailscale 或端口转发访问运行中的电脑。

在桌面端点击左侧栏底部的问号图标，可选择在默认浏览器中查看[在线帮助文档](./帮助文档.md)、[反馈 Bug](https://github.com/Fracizz/QingCode/issues/new)或[访问 GitHub](https://github.com/Fracizz/QingCode)。

## 从旧版迁移

旧版 QingCode 基于 Tauri 和 Rust，以多项目终端工作台为中心。它已归档到 [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) 分支，最后的稳定版为 v0.1.23，之后不再更新。QingCode Next 以 Agent 对话为中心重新实现，SSH 远程、终端、运行配置和手机连接在新架构中继续提供。

- Windows：安装器检测到旧版时直接覆盖安装，并保留旧版数据。首次启动后，可在侧栏「导入旧版」或命令面板中导入旧版的连接与项目。
- Android：沿用包名 `com.qingcode.companion`，可直接覆盖安装旧版 APK。

## 合规边界

QingCode Next 是用户在目标机上安装并预先完成认证的官方 Agent 的界面。它不读取或保存 Agent 凭据，不冒充官方客户端，不调用私有接口，也不替用户做审批决定。日志不会输出 token、密码或私钥。具体条款见 [Agent 适配规范](docs/agent-adapters.md)。

## 从源码运行

QingCode Next 使用 Electron 和 TypeScript 开发。桌面端在 `apps/desktop`，Android 端在 `apps/mobile`，目标机常驻服务在 `packages/server`。

`pnpm dev` 会先构建 server，再启动桌面开发环境。`pnpm check` 运行各包类型检查和 Vitest。依赖和 Electron 的离线准备流程见 [scripts/deps-via-1087.sh](scripts/deps-via-1087.sh)，开发约定见 [AGENTS.md](AGENTS.md)。

## Windows x64 打包

在当前 QingCode Next 工作树的仓库根目录运行 `pnpm package`。每次生成一个新的 `X.Y.Z-beta.N` 版本，Beta 序号以 Unix 毫秒时间戳为起点。NSIS 安装包和 `win-unpacked/` 都在仓库根的 `release/<版本>/`。

通过 Windows 构建机同时打包 Windows 安装包和 Android APK 时，运行 `python scripts/qn-package.py`。默认沿用构建机归档中的 beta 版本序列。校验后的安装包、APK 和 `SHA256SUMS-<版本>.txt` 直接放在本机仓库根的 `release/`。明确要打正式版时加 `--stable`。 [项目打包技能](.agents/skills/qn-package/SKILL.md)

两种入口都在成功出包后按产物时间保留本机最近两个版本，并清理更旧版本的产物。

覆盖安装沿用 Next 的 0.0.3 发行序列。Windows 安装器保留 Rust 数据供首次启动后选择导入。Android 继续使用包名 `com.qingcode.companion`，安装版本号单独递增以覆盖 Rust APK。

远程打包默认复用 `/home/code/QingCode-rust-archive/.dev/android-build/qingcode-android-debug.jks` 在 Windows 构建机上的同一份密钥，路径为 `D:/Code/QingCode/.dev/android-build/qingcode-android-debug.jks`。构建账号从 `%LOCALAPPDATA%\qingcode-next\android-signing.xml` 读取由 Windows DPAPI 加密的签名口令。单独调用 Android 构建脚本或指定其他密钥时，使用 `QINGCODE_ANDROID_KEYSTORE`、`QINGCODE_ANDROID_KEYSTORE_PASSWORD`、`QINGCODE_ANDROID_KEY_ALIAS` 和 `QINGCODE_ANDROID_SIGNER_SHA256`。密钥口令与密钥库口令不同时，另设 `QINGCODE_ANDROID_KEY_PASSWORD`。APK 构建时会核对发布证书指纹。

需要正式版时，在本次命令中显式设置 `QINGCODE_PACKAGE_CHANNEL=stable`。下面的命令适用于 PowerShell。

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_CHANNEL=stable&& pnpm package'
```

本地打包的基础版本取自 `apps/desktop/package.json`，最低为 0.0.3。单次指定基础版本可设置 `QINGCODE_PACKAGE_BASE_VERSION`，例如以下命令会生成新的 `0.0.4-beta.N` 本地包。

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_BASE_VERSION=0.0.4&& pnpm package --publish never'
```

### GitHub 发布

推送 `next-vX.Y.Z` 或 `next-vX.Y.Z-beta.N` 标签后，发布工作流从标签对应的提交构建上表所有产物，生成应用 SHA-256 清单并上传到同一个 GitHub Release。Beta 自动作为预发行公开，正式版先生成草稿。双语发行说明可放在 `docs/release-notes/<标签>.md`。 [发布工作流](.github/workflows/qingcode-next-release.yml)

正式版发布说明会自动链接该标签下的插件下载与制作说明。维护者在本机运行 `node --experimental-strip-types scripts/upload-release-plugins.mjs next-vX.Y.Z`，将验证通过的 `.qnplugin` 和 `.sha256` 上传到草稿并回读校验，然后公开 Release。 [插件制作与下载](docs/plugin-downloads.md) · [正式版插件发布步骤](docs/tasks/T42-offline-tool-plugins.md#制作发布附件)

Android 签名沿用旧版发布密钥。GitHub Actions 需配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD` 和 `ANDROID_KEY_ALIAS`。密钥口令不同时还需配置 `ANDROID_KEY_PASSWORD`。

### 应用内更新

Windows 和 Android 每次冷启动检查一次 GitHub 的 Next 发行版，也可在「关于」中手动检查。将同一 `next-v<版本>` 标签的产物和校验清单同步到 Gitee 后，可在 GitHub Actions 仓库变量中把 `QINGCODE_GITEE_RELEASE_REPOSITORY` 设为该仓库的 `owner/repo`，构建后的应用会同时检查并显示镜像下载入口。Windows 也接受 GitHub 提供的 SHA-256 摘要。发行版正文用 `## 中文` 和 `## English` 分段，客户端按界面语言优先展示，并提供切换。

正式版只接收正式更新，Beta 可接收更新的 Beta 或正式版。下载和校验完成后，用户可在 Windows 选择「安装并重启」，由 NSIS 覆盖安装。Android 交给系统确认安装。

## 技术栈

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2。目标机 server 只使用 Node 内置模块。Android 端由 Java 原生外壳加 WebView 组成。

## 开源致谢

感谢这些项目的维护者和贡献者分享开源成果、提供公开接口，让 QingCode Next 得以借鉴设计、使用工具并接入编程 Agent。

- 远程连接架构和 Codex 额度展示参考了 [Orca](https://github.com/stablyai/orca)。
- 对话引导、计划和后台任务交互参考了 [Paseo](https://github.com/getpaseo/paseo)。
- 目标机的历史用量页面支持读取 [ccusage](https://github.com/ccusage/ccusage) 生成的逐日报表。
- QingCode Next 通过开源编程 Agent pi 的官方 RPC 模式接入会话。[pi 源码](https://github.com/earendil-works/pi) · [RPC 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- 感谢 Anthropic 提供公开的 Agent SDK 和 CLI 接口，供 QingCode Next 接入 Claude Code。[Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
- 感谢 OpenAI 开源 Codex CLI 并提供公开的 App Server 协议，供 QingCode Next 接入 Codex 会话。[Codex CLI 源码](https://github.com/openai/codex) · [App Server 文档](https://learn.chatgpt.com/docs/app-server)
