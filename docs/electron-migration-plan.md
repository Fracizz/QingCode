# QingCode 迁移到 Electron 方案

> 状态：**已敲定（v2，2026-11-25）**，取代同日草案 v1。工作分支 `electron-migration`，从 `test`（`f9f2d911`）拉出。
> 下文"定稿决策"为结论；标注"待验证"的点由阶段 0 spike 给出结论后回填本文。

## 0. 相对草案 v1 的改动

| 项 | v1 | v2（定稿） | 原因 |
|---|---|---|---|
| 分支基线 | `master` | `test` | `master` 只比 `test` 多发版/文档提交，代码落后 33 个提交，且不含本文档 |
| 渲染进程 ↔ host 链路 | 命名管道（经主进程转发） | 本机回环 WebSocket 直连 host | 终端数据不经主进程；浏览器原生支持二进制帧；Web 测试模式可直连真实 host |
| 主进程 ↔ host 链路 | 未定 | host 子进程的 stdin/stdout（JSONL 控制通道） | 只有父进程能拿到，无需额外鉴权 |
| 命令迁移方式 | 233 个命令逐个接分发表 | `#[host_command]` 宏 + 统一注册表；Tauri 壳改为一个通用 invoke 适配器 | 两个外壳共用一份命令代码，阶段 2 即可合回 `test` |
| 前端收口 | 阶段 3 一次性替换 | 新增阶段 1：先在 Tauri 版把全部 `@tauri-apps/*` 收进 `src/lib/platform/` | 零风险、可合回 `test`，之后换外壳只改一个目录 |
| 风险验证 | 无 | 新增阶段 0 spike | 先测吞吐、启动、无边框窗口、CLI，再投入 Rust 大改 |
| 用户数据迁移 | 未提及 | 新增：WebView2 `localStorage` 迁移 | 50 个前端文件用 `localStorage`，含工作区会话、**工作区信任**、终端配置、快捷键；换 Chromium 后直接丢失 |
| PTY 宿主 | 未提及 | `qingcode-pty-host.exe` 改为 `qingcode-host.exe` 的版本化副本 | 现在复制的是 `QingCode.exe`；换外壳后 QingCode.exe 是 Electron |
| CLI | 未提及 | CLI 子命令由 host 实现；`QingCode.exe <子命令>` 在主进程最早期转发给 host | 保持 `qingcode-cli` Skill 与现有用法不变 |
| 版本号唯一来源 | `tauri.conf.json` | `package.json` | 删除 Tauri 后该文件不存在；host 与 qingcode-server 的 `build.rs` 同步改读 |
| 对话模式的远端支持 | 仅本机 | Agent 适配在本机 Node，Agent 进程可经 host 在 SSH 远端启动 | SSH 工作区的代码在远端，Agent 必须在远端运行 |

## 1. 目标与非目标

目标：

- 外壳从 Tauri 2 换成 Electron：渲染内核统一为 Chromium，摆脱 WebView2/tao 的窗口与堆损坏补丁（`src-tauri/vendor/tao`），可直接使用 TS 生态的 Agent SDK。
- 不丢现有能力：后台托管终端与接回、SSH 远端服务（qingcode-server）、Server 直连、Android 接回、工作区信任、多窗口（独立文件窗口）、Open with、CLI。
- 迁移完成后新增**对话模式**：结构化协议驱动 Claude Code / Codex / pi，与终端模式共享会话 id，可互相 resume（不同时运行）。

非目标（迁移期间不做）：

- 不换组件库、不改交互、不改 qingcode-server 与 Android 协议。
- 不把 Rust 业务重写为 Node。

## 2. 定稿决策

| # | 决策 | 结论 | 否决的方案 |
|---|---|---|---|
| D1 | 后端形态 | 保留 Rust 核心，编为独立进程 `qingcode-host.exe` | Node 重写（233 个命令 + 终端 + SSH + 移动端，数月且丢失已踩坑经验）；napi-rs 插件（绑定 Electron ABI、崩溃拖垮进程） |
| D2 | 渲染进程 ↔ host | `ws://127.0.0.1:<随机端口>`，首帧携带 256 位一次性 token，校验 `Origin`；控制/RPC 用 JSON 文本帧，终端输出用二进制帧 | 经主进程 MessagePort 转发（主进程承载高频数据）；命名管道（渲染进程无法直接访问） |
| D3 | 主进程 ↔ host | host 子进程 stdio，JSONL；stdin 关闭即 host 退出 | 另开端口/管道 |
| D4 | 命令注册 | `#[host_command]` 属性宏：保留现有函数体，从签名生成 camelCase 参数结构体并登记到 `linkme` 分布式切片；`State<T>`→`ctx.state::<T>()`，`AppHandle`→`HostContext` | 手写 233 条分发；`#[tauri::command]` 与新注册两套长期并存 |
| D5 | 过渡期 Tauri 壳 | `invoke_handler` 换成一个通用闭包：按命令名查注册表、取 JSON payload、回写结果（**待验证**） | 维护 `generate_handler!` 列表 |
| D6 | 本地文件预览（替代 `convertFileSrc`/asset 协议） | host 在同一回环端口提供 `GET /file?token=&path=`，复用 `PathAllowlist` | 主进程 `protocol.handle` 读文件（业务进主进程） |
| D7 | 前端加载 | 生产用 `app://qingcode/` 自定义协议加载 `dist/`；开发用 Vite dev server | `file://`（CSP、相对路径问题） |
| D8 | 构建 | `electron-vite`（main / preload / renderer），`electron-builder` + NSIS，`cargo` 构建 host | electron-forge（与现有 NSIS 定制衔接差） |
| D9 | 自动更新 | 沿用 `update.rs`（GitHub 优先、Gitee 兜底，下载安装包后启动），资产名改为 Electron 安装包 | electron-updater（需 `latest.yml`，Gitee 镜像同步要重做；迁移稳定后再评估） |
| D10 | 应用数据目录 | 不变：host 继续用 `app_paths`（`%APPDATA%\com.qingcode.app`，开发版 `.dev`）；Electron `userData` 指向其下 `electron/` 子目录 | 用 Electron 默认目录（与现有 SQLite、设置分家） |
| D11 | 平台 | Windows x64 / ARM64、macOS arm64 继续发布；IPC 已由 `qingcode-server::ipc` 抽象 Unix socket / 命名管道 | — |
| D12 | 对话模式 Agent 适配 | Electron `utilityProcess`（Node）里实现；Agent 进程经可替换的"进程传输"启动：本机直接 spawn，SSH 工作区经 host → qingcode-server 在远端 spawn 并管道化 stdio | 适配器写进 Rust（Claude 控制协议无正式文档，跟版本成本高） |

## 3. 现状摸底（2026-11-25 实测）

| 项 | 数据 |
|---|---|
| Tauri 命令 | 233 个，均在 `src-tauri/src/lib.rs` `generate_handler!`；145 个 async；参数中 `State<>` 172 处、`AppHandle` 46 处、`WebviewWindow`/`Window` 7 处、`Channel<>` 1 处（`direct_update` 进度） |
| Rust 与 Tauri 耦合 | `src-tauri/src` 共 131 个 .rs、约 7.7 万行；非测试文件中 67 个引用 `tauri`，集中在 `lib.rs`、`git.rs`、`mobile/tauri_commands.rs`、`commands/cmd_fs.rs`、`remote_ssh/*_cmds.rs` |
| 后端→前端事件 | 约 35 处 `emit`/`emit_to`：`terminal-data`、`terminal-exit`、`terminal-input-error`、`terminal-screen`、`fs-change`、`ssh-transfer-progress`、`open-files`、`cli-request`、`mobile-request` 及 SSH 终端/服务状态等。面很窄，事件总线改造量小 |
| 终端输出 | 每块最多 32 KiB，base64 + JSON 事件；已有基准 `scripts/perf/terminal-ipc-frontend.mjs` 与 `terminal::tests::bench_terminal_emit_encoding`，作为阶段 0 对比基线 |
| 本机 PTY 宿主 | 已是独立进程：`qingcode-server` daemon（命名管道 + token），运行体为 `QingCode.exe` 的版本化副本 `qingcode-pty-host.exe`（`local_pty_host.rs`） |
| CLI | `QingCode.exe <子命令>` 由 `cli::try_run_as_cli` 处理；`qingcode-cli.exe` 是控制台转发器（`src/bin/qingcode-cli.rs`）；GUI↔CLI 走回环 TCP JSON 行（`ipc/mod.rs`，协议版本 2） |
| 窗口 | 主窗口 + 独立文件窗口（多窗口），无边框；按窗口 label 维护预热池（`ShellPrewarmPool` 等），窗口销毁时清理；单实例经 `tauri-plugin-single-instance` 路由文件 |
| 前端 `@tauri-apps/*` | 62 个非测试文件：event 18、opener 17、dialog 17、mocks 13、core 6、window/webview/webviewWindow/path 10。`invoke` 已收口到 `src/lib/tauri.ts` 的 `safeInvoke`（343 处调用，含 SSH 命令改路由） |
| 原生能力调用 | dialog：`ask` 24、`open` 13、`save` 4；opener：`revealItemInDir` 32、`openPath` 25、`openUrl` 16；`onDragDropEvent` 3、`data-tauri-drag-region` 2、`onFocusChanged` 7、`toggleMaximize` 4、`onCloseRequested` 1、`convertFileSrc` 1 |
| WebView 持久化 | 50 个文件使用 `localStorage`，关键键：`qingcode:workspace-session`、`qingcode:workspace-trust`、`qingcode:terminal-profiles`、`qingcode:shortcuts`、终端列表布局等 |
| 浏览器测试后端 | `src/dev/webTestBackend.ts`、`src/dev/webTestRuntime.ts`，基于 `@tauri-apps/api/mocks` |
| 版本号 | `tauri.conf.json` 为唯一来源，`src-tauri/build.rs` 与 `qingcode-server/build.rs` 读取 |

## 4. 目标架构

```
QingCode.exe（Electron）
 ├─ main：窗口/多窗口、单实例与文件路由、托盘、原生对话框、shell 打开、CLI 早期转发、拉起 host
 │    └─ stdio JSONL ──────────────────────────────┐
 ├─ preload：contextBridge 暴露 platform（dialog / shell / window / hostEndpoint / getPathForFile）
 ├─ renderer：现有 React 前端                         │
 │    └─ src/lib/platform/*（唯一允许接触外壳的目录）    │
 │         └─ WebSocket ─────────────────────────┐  │
 └─ utilityProcess（Node，阶段 8）：Agent 适配       │  │
                                                  ▼  ▼
qingcode-host.exe（Rust，原 src-tauri 核心）
 ├─ 命令注册表（233 个命令，按名分发）
 ├─ 事件总线（广播 / 指定窗口 / 指定连接）
 ├─ 回环 HTTP+WS：RPC、事件、终端二进制流、/file 预览
 ├─ CLI 子命令、CLI↔GUI 桥（ipc/mod.rs 不变）
 ├─ 移动端 hub（Android 协议不变）
 └─ 拉起 / 连接 qingcode-pty-host.exe（host 的版本化副本，命名管道，不变）
      └─ SSH：qingcode-server（协议不变）
```

原则：

- 主进程零业务、零同步 I/O；native 模块只在 host / utilityProcess。
- host 崩溃不丢终端：本机托管终端在 pty-host 里，host 重启后按现有接回流程恢复；主进程负责重启 host 并通知渲染进程重连。
- 后台标签停渲染，只维护 vt100 状态；接回先发快照再接流（沿用现有实现）。
- 安全基线：`contextIsolation`、`sandbox: true`、`nodeIntegration: false`；`setWindowOpenHandler` 一律拒绝并改走 `shell.openExternal`；拦截 `will-navigate`；保留现有 CSP（`connect-src`/`img-src` 改为 host 回环地址）。

## 5. 协议与接口

### 5.1 HostContext（Rust）

```rust
pub struct HostContext { /* Arc 内部共享 */ }
impl HostContext {
    pub fn state<T: Send + Sync + 'static>(&self) -> &T;          // 取代 State<T> / app.state()
    pub fn emit<P: Serialize>(&self, event: &str, payload: P);      // 广播
    pub fn emit_to<P: Serialize>(&self, window: &WindowId, event: &str, payload: P);
    pub fn emit_bytes(&self, stream: StreamKind, id: &str, seq: u64, data: &[u8]); // 终端输出
    pub fn paths(&self) -> &HostPaths;                               // 取代 app.path()
    pub fn shell(&self) -> &ShellBridge;                             // 请求外壳：开窗口、聚焦、窗口列表
}
pub struct CallContext { pub host: HostContext, pub window: WindowId, pub call_id: u64 }
```

- 命令签名：`#[host_command] async fn create_terminal(cx: &CallContext, args...) -> Result<T, String>`；宏生成 `#[serde(rename_all = "camelCase")]` 参数结构体，与现有前端传参完全一致。
- 需要窗口的命令（原 `WebviewWindow` 参数）改用 `cx.window`；创建窗口改为 `cx.host.shell().open_window(...)`，由外壳实现。
- `Channel<String>`（服务端更新进度）改为 `cx.progress(...)`，以 `call_id` 关联推送到发起方连接。
- 过渡期 Tauri 壳实现同一组 trait（`EventSink`、`ShellBridge`），因此阶段 2 之后 Tauri 版与 Electron 版共用全部命令代码。

### 5.2 渲染进程 ↔ host（WebSocket）

| 帧 | 方向 | 格式 |
|---|---|---|
| hello | R→H | `{"t":"hello","token","window":"main","protocol":1}`，失败即断开 |
| call | R→H | `{"t":"call","id":1,"cmd":"read_file","args":{...}}` |
| result | H→R | `{"t":"result","id":1,"ok":true,"data":...}` / `{"ok":false,"error":"..."}` |
| progress | H→R | `{"t":"progress","id":1,"data":...}` |
| event | H→R | `{"t":"event","name":"fs-change","payload":...}` |
| 终端输出 | H→R | 二进制：`u8 类型 \| u8 id 长度 \| id \| u64 seq \| 原始字节`，不再 base64 |

- token 由主进程生成，经 stdio 传给 host、经 preload 传给对应窗口；每个窗口一条连接，连接即窗口身份，`emit_to` 按连接路由。
- 断线：渲染进程指数退避重连，重连后重新订阅终端（沿用接回快照逻辑）。
- 背压：沿用现有"前端积压过多时暂停 PTY 读取"闸门（`set_terminal_output_paused`）。

### 5.3 主进程 ↔ host（stdio JSONL）

- host→main：`ready{port}`、`open_window{label,url}`、`focus_window{label}`、`quit`。
- main→host：`init{token,windows}`、`window_created{label}`、`window_closed{label}`（触发预热池清理，取代 `on_window_event`）、`second_instance{argv,cwd}`（交给 `file_associations` + `LaunchFiles` 处理）。

### 5.4 前端 `src/lib/platform/`

| 模块 | Tauri 实现（阶段 1） | Electron 实现（阶段 4） |
|---|---|---|
| `invoke.ts` | `@tauri-apps/api/core` | host WebSocket RPC |
| `events.ts` | `@tauri-apps/api/event` | host 事件帧 |
| `dialog.ts` | plugin-dialog | preload → `dialog.showMessageBox` / `showOpenDialog` / `showSaveDialog` |
| `shell.ts` | plugin-opener | preload → `shell.openExternal` / `openPath` / `showItemInFolder` |
| `window.ts` | api/window、webviewWindow | preload → `BrowserWindow` 控制；拖拽区改 `-webkit-app-region` |
| `dragDrop.ts` | `onDragDropEvent` | HTML5 drop + `webUtils.getPathForFile` |
| `fileUrl.ts` | `convertFileSrc` | host `/file` URL |

- ESLint `no-restricted-imports`：`src/lib/platform/` 之外禁止导入 `@tauri-apps/*` 与 `electron`。
- `src/lib/tauri.ts` 的 SSH 命令改路由逻辑移入 `invoke.ts`，与外壳无关。
- Web 测试：保留 `webTestBackend`（mock 传输）；新增"连真实 host"模式，浏览器直连本机 host 做端到端测试。

## 6. 阶段计划

按"专注会话"（约 1–2 小时、完成一个模块）估算。"合回 test"表示该阶段改动对 Tauri 版无副作用，完成即合入 `test` 正常发版，降低长期分支冲突。

| 阶段 | 内容 | 会话 | 合回 test | 验收 |
|---|---|---|---|---|
| 0 spike | `electron/` 骨架（electron-vite）+ 最小 host bin（`create_terminal`/`write_terminal`/`resize_terminal` + `terminal-data`）；验证 D2 吞吐、D5 通用 invoke、无边框窗口、单实例、CLI 转发 | 2–3 | 否（spike 代码留在分支） | 终端吞吐 ≥ 现有 base64 方案；冷启动到首屏 ≤ 1.5 s；结论回填本文 |
| 1 前端收口 | 建 `src/lib/platform/`，62 个文件改为经它访问外壳；加 ESLint 规则；`localStorage` 关键键迁入 host 持久化（见 §7） | 2–4 | **是** | `pnpm check` 通过；`platform/` 外无 `@tauri-apps` 导入 |
| 2 Rust 去 Tauri 化 | 拆 crate：`qingcode-core`（无 tauri 依赖）+ `src-tauri`（薄壳）；`HostContext`/`CallContext`/事件总线；`#[host_command]` 宏；用 ast-grep/脚本批量改签名；Tauri 壳换通用 invoke | 8–14 | **是**（分模块小批合入） | `cargo tree -p qingcode-core` 无 tauri；Tauri 版功能不变 |
| 3 host 进程 | `qingcode-host` bin：WS/HTTP 服务、stdio 控制、`/file`、CLI 子命令、pty-host 改为复制 host、版本号改读 `package.json` | 3–5 | 部分（版本号来源） | 浏览器直连 host 跑通文件、终端、SSH |
| 4 Electron 外壳 | main/preload 全部功能：多窗口、独立文件窗口、单实例路由、Open with、托盘、对话框、关闭流程、`platform/*` 的 Electron 实现 | 3–5 | 否 | 对等清单（§6.1）全部可操作 |
| 5 打包与 CI | electron-builder + NSIS（沿用 `installer.nsi` 中的定制项）、附带 host/servers、`release.yml` 三平台、Gitee 同步资产名、`package:local`、`smoke:start` | 3–6 | 否 | CI 产出三平台安装包并通过冒烟 |
| 6 回归 | 按 §6.1 逐项验收，含 SSH 一次性远端项目全套用例 | 5–8 | — | 全部通过，无 P0/P1 |
| 7 切换发布 | Tauri 过渡版（导出 `localStorage`、提示下载）→ Electron 首个 beta → 稳定版；删除 `src-tauri` 薄壳与 `vendor/tao` | 2–3 | — | 老用户升级后会话、信任、配置完整 |
| **小计** | | **约 28–48** | | |
| 8 对话模式 | 统一 Agent 事件模型 + 三个适配器 + 对话 UI + 远端进程传输 | 10–20 | — | 见 §8 |

### 6.1 对等验收清单

本机终端（新建/输入/粘贴附件/resize/宽字符/关闭/后台托管/重启接回）；SSH（首次指纹确认、重连、信任拒绝、根目录与符号链接拒绝、SFTP 写、远端 PTY、Git、本地↔远端传输）；Server 直连与远端服务更新进度；文件树/编辑/搜索/外部变更；Git 面板与推送同步；Markdown 图片预览；多窗口与独立文件窗口；Open with 与单实例路由；CLI 全部子命令与 `qingcode-cli` Skill；Android 配对与接回；更新检查与安装；设置 JSON5 读写；关闭流程（未保存提示、托管终端保留）。

### 6.2 省额度做法

1. 机械改动先写 ast-grep 规则 / 脚本一次跑完，AI 只处理编译错误与特例。
2. 批量修错、补测试用便宜模型；架构与疑难问题用强模型。
3. 每个阶段/模块新开会话，以本文档交接进度（完成后在 §10 打勾）。
4. 先 grep 定位再读片段，避免通读大文件。
5. 阶段 1–2 即使最终不迁移也是净收益，优先完成。

## 7. 数据与兼容

- **`localStorage`**：阶段 1 把需要长期保留的键（工作区会话、工作区信任、终端配置、快捷键、终端列表布局等）改为经 host 存入应用数据库/设置文件，读取时兼容旧 `localStorage` 并一次性迁移；纯 UI 偏好允许丢失。阶段 7 的 Tauri 过渡版再做一次全量导出兜底，Electron 首次启动导入。
- **应用数据目录**：不变（D10），SQLite、设置、诊断日志、客户端 id 原样沿用。
- **托管终端**：Electron 版首次启动时旧 Tauri 版的 pty-host 仍在运行，按现有"旧宿主只负责接回、空闲退出"规则处理，无需特殊迁移。
- **安装位置与 Open with**：沿用 `currentUser` 安装与 HKCU 注册；安装器需清理 Tauri 版的卸载项与快捷方式，避免两份共存。
- **CLI**：`QingCode.exe <子命令>` 与 `qingcode-cli.exe` 用法、输出与退出码不变。

## 8. 对话模式（阶段 8）

| Agent | 对话模式 | 终端模式 | 续接 |
|---|---|---|---|
| Claude Code | `@anthropic-ai/claude-agent-sdk`（`canUseTool` 审批、`resume`、流式消息）；远端用 SDK 的自定义进程启动钩子接 host 远端管道（**待验证**） | PTY 跑 `claude` | session_id，`~/.claude/projects/*.jsonl` |
| Codex | 子进程 `codex app-server`（JSON-RPC，thread/turn/item，审批事件）；类型从其 schema 生成 | PTY 跑 `codex` | thread id，`~/.codex/sessions` |
| pi | 子进程 `pi --mode rpc`（JSONL，按 id 关联，`agent_settled` 判结束） | PTY 跑 `pi` | JSONL 会话 |
| 其他 | ACP TS SDK 通用适配 | 任意 CLI | — |

- 统一事件模型：消息增量、工具调用、审批请求、文件改动、本轮结束、用量；UI 只看能力声明不看 Agent 名。
- 进程传输接口：`spawn(cmd, args, cwd, env) → {stdin, stdout, stderr, exit}`；本机实现直接 spawn，远端实现为 host 新增的 `proc_spawn_piped` 命令（经 qingcode-server，需在 qingcode-contracts 增加消息类型，属向后兼容的协议扩展）。
- Windows：npm 安装的 CLI 是 `.cmd` shim 需单独解析；pi 依赖 Node ≥ 22；ConPTY 的 resize / 宽字符 / 子进程残留沿用现有处理。
- Claude stream-json / 控制协议文档不全，需版本探测与兼容测试；Codex app-server 协议演进中，类型必须从 schema 生成。

## 9. 前端组件（迁移完成后）

- 迁移期间**不换组件库**。之后底层交互换为 Radix 原语，按 shadcn 方式复制源码进项目，样式继续用 `src/styles/theme.css` token 与 `DESIGN.md` 规范；替换优先级 ContextMenu → Dialog → Select → Tooltip。
- 配套：`cmdk`、`sonner`、`react-resizable-panels`、`@dnd-kit`、`lucide-react`。
- 对话 UI：`react-markdown` + `shiki`（worker 内高亮），消息列表虚拟滚动；工具调用 / 审批 / diff 卡片自研。
- 编辑器与终端不变：CodeMirror 6 + `@codemirror/merge`、xterm。
- 不选 Ant Design / Arco / Semi / MUI / Mantine / Fluent：自带视觉与 IDE 深色风格冲突、体积大或与 Tailwind 4 混用别扭。

## 10. 分支、进度与发布

- `electron-migration` 从 `test` 拉出，**每周至少合入一次 `test`**；阶段 1–2 的改动以小批 PR 合回 `test`，长期分支只保留 Electron 专属内容（`electron/`、host bin、打包与 CI）。
- 迁移期间 `test` 上新增命令须使用 `#[host_command]`（阶段 2 落地后），新增前端外壳调用须经 `src/lib/platform/`（阶段 1 落地后）。
- 切换发布见阶段 7；切换后 GitHub/Gitee Release 资产名、README"不打包 Chromium"等表述同步修改。

进度：

- [ ] 阶段 0 spike（结论回填 §2 D2/D5、§8 待验证项）
- [ ] 阶段 1 前端收口
- [ ] 阶段 2 Rust 去 Tauri 化
- [ ] 阶段 3 host 进程
- [ ] 阶段 4 Electron 外壳
- [ ] 阶段 5 打包与 CI
- [ ] 阶段 6 回归
- [ ] 阶段 7 切换发布
- [ ] 阶段 8 对话模式

## 11. 风险与影响

| 风险 | 影响 | 应对 |
|---|---|---|
| 安装包约 16 MB → 约 100 MB，空闲内存上升 | 用户感知、README 表述 | 发版说明明确；host 继续用尺寸优化 profile |
| 回环端口被本机其他进程连接 | 安全 | 256 位一次性 token + `Origin` 校验 + 只绑 127.0.0.1；token 不落盘 |
| 通用 invoke 在 Tauri 2.11 不可行 | 阶段 2 无法提前合回 | spike 验证；不可行则用宏同时生成 `#[tauri::command]` 包装与 `generate_handler!` 列表 |
| `localStorage` 迁移遗漏 | 老用户丢会话/信任 | 阶段 1 列全键清单并写测试；阶段 7 过渡版全量导出兜底 |
| 长期分支冲突 | 合并成本 | 阶段 1–2 合回 `test`；每周合入 |
| 构建链变为 pnpm + electron-builder + cargo | CI 时长 | host 沿用现有 Rust 缓存；Electron 下载走缓存 |
| Agent 协议变化 | 对话模式稳定性 | 版本探测、schema 生成类型、兼容测试；对话模式放在迁移之后 |

Android 端与 qingcode-server 协议不变，不受迁移影响（对话模式远端扩展为向后兼容新增）。
