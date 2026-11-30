<p align="center">
  <img src="./branding/icon.svg" alt="QingCode Next" width="96" />
</p>

<h1 align="center">QingCode Next</h1>

<p align="center"><b>在本机、SSH 和 Windows 目标机上驾驶 Codex、Claude、pi，离开电脑后用手机接着同一个对话。</b></p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><strong>下载</strong></a> ·
  <a href="./帮助文档.md"><strong>使用说明</strong></a> ·
  <a href="./docs/client-capabilities.md">电脑版与手机版能力</a> ·
  <a href="./docs/agent-capabilities.md">Agent 能力矩阵</a> ·
  <a href="./docs/roadmap.md">路线图</a>
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <b>简体中文</b>
</p>

- **对话优先**：Codex、Claude、pi 的对话放在同一个工作台里，支持流式回复、审批、提问、计划、子代理、后台任务、引导与排队。
- **哪台机器都一样**：本机、SSH 主机和 TLS 直连目标运行同一份 server。Windows 目标和 Linux 目标使用同一套功能。
- **断线不丢对话**：对话和终端由目标机上的常驻 daemon 托管。关闭窗口或网络中断后，Agent 继续运行，重连时接回原对话。
- **手机接着用**：Android 端通过已配对的电脑访问目标，可以查看进度、回复审批、继续发送消息和打开终端。
- **够用的开发闭环**：文件树与编辑、差异、Git 面板、多标签终端、运行配置和定时任务都在同一个窗口。
- **只用官方程序**：QingCode Next 通过公开接口调用用户自行安装的官方 Agent。模型请求由目标机上的官方程序发出，审批由用户决定。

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
| 运行中交互 | 运行中发送默认引导，也可以改为排队或打断后发送。排队消息可编辑，并在重启后保留 |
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

## 使用前提

- 桌面端：Windows x64。
- 目标机：本机或可通过 SSH 访问的 Linux / Windows 主机。远端缺少 Node ≥ 18 时，若安装包带有对应平台的内置 Node，会自动推送使用。
- Agent：目标机上已安装并登录官方 `codex`、`claude` 或 `pi`。QingCode Next 只检测登录状态，并提示到官方程序中登录。
- 手机端：Android 8.0 及以上，并且能通过局域网、Tailscale 或端口转发访问运行中的电脑。

逐步操作、快捷键与常见问题见[使用说明（帮助文档）](./帮助文档.md)。

## 合规边界

QingCode Next 是独立的第三方客户端，与 OpenAI 和 Anthropic 无隶属关系。用户在自己管理的目标机上安装官方 Agent，并在官方程序中完成登录或配置 API Key。Claude 接入通过官方 Agent SDK 启动用户已安装的原版 Claude Code。

QingCode Next 不管理 Agent 账号、订阅、额度或计费，不读取或保存 Agent 登录凭据，也不调用私有接口。用量和费用按服务商规则计入用户自己的账号。具体范围见 [Agent 适配规范](docs/agent-adapters.md)。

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

GitHub 发布配置读取当前工作树的 `origin`，Beta 使用预发行，标签以 `next-v` 开头。

### 应用内更新

Windows 和 Android 每次冷启动检查一次 GitHub 的 Next 发行版，也可在「关于」中手动检查。构建两端前，将 `QINGCODE_GITEE_RELEASE_REPOSITORY` 设为官方 Gitee 仓库的 `owner/repo`，即可同时检查和显示该镜像的下载入口。两个发布源使用同一 `next-v<版本>` 标签，上传 `QingCode-Next-<版本>-x64.exe`、`QingCode-Next-<版本>-android.apk` 和 `SHA256SUMS-<版本>.txt`。Windows 也接受 GitHub 提供的 SHA-256 摘要。发行版正文用 `## 中文` 和 `## English` 分段，客户端按界面语言优先展示，并提供切换。

正式版只接收正式更新，Beta 可接收更新的 Beta 或正式版。下载和校验完成后，用户可在 Windows 选择「安装并重启」，由 NSIS 覆盖安装。Android 交给系统确认安装。

`rg` 离线插件包可随同版本作为独立附件发布。制作命令与平台清单见[离线工具插件](docs/tasks/T42-offline-tool-plugins.md#制作发布附件)。

## 技术栈

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2。目标机 server 只使用 Node 内置模块。Android 端由 Java 原生外壳加 WebView 组成。
