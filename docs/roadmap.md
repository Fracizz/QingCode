# QingCode — 路线图

> 2026-11-27 整理，`next` @ `6e1da69e`。产品定位与后续方向见[产品方向](product-direction.md)，当前能力见 [Agent 能力矩阵](agent-capabilities.md)和[电脑版与手机版能力对齐](client-capabilities.md)。已完成的任务卡已从 `docs/tasks/` 移除，需要时到 Git 历史查看（整理前的最后版本为 `6e1da69e`）。

## 1. 已交付（MVP 之后）

验收指在真实目标机或 Android 设备上跑通；未注明的只经过类型检查与单测。

| 模块 | 内容 | 验收情况 |
|---|---|---|
| 文件、Git | server 协议（`packages/protocol/src/workspace.ts`），文件查看与 CodeMirror 编辑、冲突合并、差异视图，文件树与搜索，Git 面板 | 10.87 直连实测 `git.status`、`fs.read` |
| 终端 | daemon 托管、Python PTY 加 `script` 兜底、断线接回；桌面 xterm 多标签；手机终端需在电脑端单独开启 | 93 上 daemon 端到端 34 项通过；手机终端待真机 |
| 远程 | SSH 部署、TLS 直连（证书指纹固定、每客户端授权）、记住密码 | 10.87 跑通 Claude |
| Windows 目标 | 路径、编码、监听、搜索、Git、Agent 解析 | 本机验收，见 [Windows 验收](windows-acceptance.md) |
| Agent | Claude 桥、pi 适配、模型与推理强度、访问模式（含完全访问）、配置目录生效、引导与轮次对齐 Paseo（T40） | 见能力矩阵；T40 未实机 |
| 输入与命令 | `@` 引用文件、粘贴拖入图片（含合计大小检查）、斜杠命令、命令面板、发送队列编辑与持久化 | |
| 工作台 | 设置、运行配置（兼容 `.qingcode/run.json`）、项目信任确认、中英文界面、系统托盘 | |
| 手机 | 多 Agent、模型选择、只读文件浏览与下载、多电脑会话隔离、扫码配对、应用内更新 | T39 真机项待验 |

## 2. 进行中与待验收

| 卡 | 内容 | 状态 |
|---|---|---|
| A2 | 10.87 Windows 直连、93 Linux SSH 完整验收 | 已有分项记录，完整验收待补，按 [Windows 验收 §7](windows-acceptance.md) |
| [T31](tasks/T31-windows-conpty.md) | Windows ConPTY | 10.87 的系统 ConPTY 已通过 daemon 实测，见 [Windows 验收 §9](windows-acceptance.md#9-桌面终端)。Electron 安装与升级、SSH 远端链路待验 |
| [T39](tasks/T39-mobile-workspace.md) | 手机工作台与会话恢复 | 已实现；待验双电脑切换、换网、扫码、选图、下载、覆盖安装 |
| [T40](tasks/T40-paseo-alignment.md) | 对齐 Paseo：引导、轮次、计划、后台任务 | 已实现，在 `0.0.3-beta.7` 中；待用真实 Claude、Codex、pi 验收 |
| [T41](tasks/T41-scheduled-tasks.md) | 桌面定时任务（Codex、Claude、pi） | 已实现；待 Windows 本机与 Linux SSH 真机验收 |
| [T43](tasks/T43-desktop-composer-shortcuts.md) | 电脑端输入框快捷标签 | 已实现，自动化与 Electron 渲染层验收通过，待 Windows 实机验收 |
| [T42](tasks/T42-offline-tool-plugins.md) | ripgrep、ccusage 离线包制作、导入与目标安装，ccusage 用量读取 | 已实现；待多平台安装、GitHub 附件发布和实际报表验收 |
| [T44](tasks/T44-idle-quota.md) | Codex 按活动读取额度，Claude 优先使用推送并按需补查 | 待真机验收 |
| [T45](tasks/T45-mobile-web.md) | iPhone Safari 手机网页版与登录、浏览器完整工作台 | 待实机验收局域网 HTTP 登录、键盘、换网和添加到主屏幕，以及经 HTTPS 和 Hub 使用完整工作台 |
| [T46](tasks/T46-mcp-and-plugins.md) | MCP 会话详情、Codex 插件清单和离线工具状态 | 已实现；待多平台实机验收 |
| [T47](tasks/T47-paseo-workspace-and-agent-controls.md) | 待处理、worktree、差异批注、命名预设及三种 Agent 的公开操作 | 待 Windows、SSH 和手机联动验收 |
| [T48](tasks/T48-composer-input-history.md) | 桌面和手机的纯文本输入历史 | 已实现，待 Windows、Android、iPhone Safari 实机验收 |
| [T49](tasks/T49-browser-preview.md) | 桌面内置浏览器与元素批注，桌面、手机通过 SSH、TLS 和 Hub 预览开发服务 | 待 Windows、Linux SSH 和 Android 实机验收 |
| [T50](tasks/T50-agent-project-management.md) | 通过远程对话查询、添加和移除电脑项目 | 已接入，待 Windows、SSH 和手机实机验收 |
| [T51](tasks/T51-terminal-output.md) | 桌面终端输出定位源码与复制可见输出 | 已实现，待 Windows 本机与 Linux SSH 实机验收 |
| [T52](tasks/T52-agent-terminal-mode.md) | Agent 终端对话模式（按连接 × Agent 默认方式）、电脑与手机互相接管、终端附件与长文本 | 已实现，待三种 Agent 在 Windows 本机、Linux SSH 与手机实机验收 |
| [T53](tasks/T53-project-groups.md) | 项目组：按物理父目录组织多个仓库，参考 Orca 项目组与目录工作空间 | 已实现，待 Windows 本机与 Linux SSH 实机验收 |
| [T54](tasks/T54-project-extra-dirs.md) | 项目附加目录：同一主机的其他目录交给三种 Agent 读写并加载技能 | 已实现，待 Windows 本机与 Linux SSH 实机验收 |
| T55、T56 | 跨目标派发与主控远程执行 | 已从 test 分支移除，代码与任务卡归档在 `archive/t55-delegation` 分支 |
| [T57](tasks/T57-self-hosted-hub.md) | 自托管 QingCode Hub，共享公网端口、隔离账号、桌面管理和手机配对 | 本地双电脑联通，待公网和真机验收 |
| [T58](tasks/T58-quota-warmup.md) | 定时额度预热（Codex、Claude）与独立的 Codex 使用重置卡任务 | 已实现；待 Windows 本机与 Linux SSH 真机验收 |
| [T59](tasks/T59-cross-host-handoff.md) | 会话跨机器迁移与同仓库跨主机关联 | 已实现，待 Windows 本机与 Linux SSH 实机验收 |
| [T60](tasks/T60-visual-enhancements.md) | 工作过程、上下文、子代理与资源的可视化增强，桌面「待处理」入口 | 第一批已实现，待三种 Agent 在 Windows 本机与 Linux SSH 实机验收 |
| [T61](tasks/T61-account-mesh.md) | 账户互联：各设备自行接入 Hub，手机直达任意设备上的项目 | 自动化与双桌面联调已通过，Hub 与 TLS 签名更新已在 Linux 本地验证，待发布密钥配置、Android 真机和三系统自启验收 |
| [T62](tasks/T62-claude-loop-keepalive.md) | 有定时唤醒的 Claude 对话不被空闲回收和自动升级打断 | 已实现，待真实 40 分钟及跨平台验收 |
| [T63](tasks/T63-android-notifications.md) | `qn notify` 送达手机，Android 通知直达对话、处理后撤下、常驻显示任务状态，二期支持在通知中审批和回复 | 已实现，待 Android 真机及多连接验收 |
| [T64](tasks/T64-worktree-checkpoints.md) | 用影子 Git 仓库为三种 Agent 保存代码快照并支持回滚 | 已实现，待 Windows 和 Linux SSH 验收 |
| [T65](tasks/T65-chat-content-search.md) | 桌面和手机搜索对话正文 | 已实现，待双端跨平台验收 |
| [T66](tasks/T66-worktree-landed-status.md) | 独立工作区管理列表按需查看相对目标分支的合入状态 | 已实现，待 Windows 和 Linux SSH 验收 |
| [T67](tasks/T67-chat-later-and-preload.md) | 对话「稍后处理」，手机按住对话行时提前加载 | 两项已实现，待真机及跨时区验收 |
| [T68](tasks/T68-real-cli-fake-model-tests.md) | 用真实 CLI 和本地假模型服务测试消息送达、启动提示与进程生命周期 | 已实现，待 Windows 验收，Codex 终端仍尝试外连 |
| [T69](tasks/T69-mobile-reliability.md) | 手机停止防误触、启动崩溃保护和可导出的连接日志 | 已实现，待 Android 真机验收 |
| [T70](tasks/T70-resume-after-limit.md) | 限额重置后按用户逐次开启的安排继续对话 | 已实现，待真实重置及双端同步验收 |
| [T71](tasks/T71-pr-ci-status.md) | 显示对话分支的 PR 与 CI 状态，二期支持把失败信息交给 Agent 修复 | 两期已实现，待跨平台及进行中检查验收 |
| [T72](tasks/T72-android-share-target.md) | 从 Android 系统分享文字和图片到对话草稿 | 已实现，待 Android 真机验收 |
| [T73](tasks/T73-mobile-long-diff.md) | 手机长差异与长文件分块渲染，先测量再决定是否优化 | 已分块并测量浏览器，待双端真机复测 |
| [T74](tasks/T74-postmortems.md) | 建立事故复盘库，记录反复出现或代价大的问题，发版前对照检查 | 已建立六篇复盘并完成历史版本回查 |
| [T75](tasks/T75-claude-recap.md) | Claude 终端聊天显示 CLI 自带的进度回顾 | 已实现，待双端实机验收 |
| [T76](tasks/T76-one-off-schedule.md) | 单次定时发送，对话忙时等空闲后再发 | 已实现桌面入口，待 Windows 和 Linux SSH 验收 |
| [T77](tasks/T77-target-keep-awake.md) | 目标机运行任务时由 daemon 阻止空闲休眠 | Windows 验收机未开启空闲休眠，待复现 |
| [T78](tasks/T78-server-session-upgrade.md) | Keep chat available during Server updates | Implemented, pending installed Windows, SSH and mobile acceptance |
| [T79](tasks/T79-message-translation.md) | Node-local translation of outgoing messages, automatic titles and final agent replies with original-text history | MVP on feature branch, pending real provider and device acceptance |
| [T80](tasks/T80-desktop-draft-persistence.md) | Keep unsent desktop drafts across restarts | Implemented, pending acceptance in the installed Windows app |
| [T81](tasks/T81-worktree-setup-and-cleanup.md) | Setup commands for new worktrees, and cleanup of worktrees that contain ignored files | Implemented, pending Windows and Linux SSH acceptance |
| [T82](tasks/T82-ci-on-push.md) | Run type checks and tests on every push and pull request | Backlog |
| [T83](tasks/T83-pr-watch.md) | Watch a pull request and continue the chat on failures or review requests, enabled per pull request | Backlog |
| [T84](tasks/T84-agent-chat-collaboration.md) | Let an Agent start other chats on the same target and read their results, enabled per chat | First version implemented, pending Codex, Windows and Linux SSH acceptance |
| 应用内更新 | Windows 与 Android 检查 GitHub 和已配置的发布镜像，显示双语升级说明，下载并验证平台安装包 | 待发布源与覆盖安装实机验收 |
| 多平台发布 | `next-v` 标签触发 Windows x64、Android、Linux x64、macOS Apple Silicon 与 Intel 构建，并附 Linux x64 与 arm64 的 Hub 部署包。双语说明须包含 [Android 与电脑版兼容性声明](release-notes/README.md)。正式版先生成草稿，维护者可从本地验证并上传插件后公开 | 待 GitHub Actions 全平台出包、草稿发布及安装验收 |

## 3. 后续方向

继续 [T47](tasks/T47-paseo-workspace-and-agent-controls.md) 的两端实机验收。T62 至 T77 参考 alma 整理，优先补齐定时唤醒、真实 CLI 与 Android 的实机验收。后续方向见[产品方向 §3](product-direction.md)。定时任务由 [T41](tasks/T41-scheduled-tasks.md) 跟踪，额度预热与重置卡过期前自动使用由 [T58](tasks/T58-quota-warmup.md) 跟踪。

**延后**：远端 server 管理（日志、重启、升级）与系统指标、文件上传和拖放到文件树、桌面安装包签名、浅色主题、多窗口、手机 Git 写操作、连接预热。

**不做**：`qingcode-cli` 子命令兼容（项目信任已另行实现为打开项目前确认）。

Agent 交互使用厂商官方公开且适用于当前场景的能力。Claude 对话由目标机上用户已登录的官方 CLI 驱动。会话数据可以只读访问，见 [Agent 适配规范 §2](agent-adapters.md#2-允许的接入方式白名单)。

## 4. 架构原则

- **能力全部放在 qn-server**：本机与远端都是"客户端 → qn-server"，文件、Git、终端只实现一次。
- 纯逻辑（porcelain 解析、路径与链接解析、diff 处理）与 I/O 分离，纯函数配 Vitest 单测。
- 单帧上限 16 MiB（mvp.md §4）：读文件限量加分段，二进制不走文本通道。
- 路径一律绝对路径；相对路径由客户端按会话 cwd 或项目根解析后再请求。
- server 侧优先用 Node 内置模块，新增依赖须能随 server 部署到各平台目标机；Git 直接调用 `git` CLI，缺 git 时返回 `git_missing`。

## 5. 已定决策

1. 只读高亮用 shiki，编辑器用 CodeMirror 6。
2. 文件面板实现为右侧停靠栏，与对话并排、可收起。
3. Git 推送、拉取只用目标机已有凭据（ssh-agent、credential helper），`GIT_TERMINAL_PROMPT=0` 加 `BatchMode=yes` 快速失败，返回 `auth_required`。
4. 终端：Linux 远端用 Python PTY 或 `script` 兜底。Windows 可用 PowerShell 宿主调用系统 ConPTY，本机 x64 Electron daemon 可优先加载随包提供的预编译模块。
5. 手机只提供只读的文件浏览、搜索、下载及对话内查看；文件与 Git 写操作只在桌面界面，包括单独授权后在浏览器中打开的完整工作台。
6. 桌面启动时随目标连接预取模型列表，两端复用目标服务的结果。pi 首次没有缓存时，通过官方离线 RPC 读取模型与默认推理强度，关闭工具和扩展，不创建持久会话；正式会话就绪后补齐扩展提供的模型。两端复用同一运行进程最近 15 秒内成功取得的完整模型表，进程或已知模型状态变化时重新读取。
7. 两端运行中发送默认排队，可改为引导或打断后发送（T40）。

## 6. 实施约定

- 契约先行：协议类型放 `packages/protocol/src/workspace.ts`；server 处理函数登记在 `packages/server/src/workspace/` 的 `fs/`、`git/`、`run/`、`terminal/`；渲染进程用 `features/workspace/serverCall.ts` 调用，用 `openers.ts` 打开文件和差异。
- 渲染进程功能放 `features/<名称>/`，只导出集成点；接入布局（App、MessageItem、侧栏）由总管统一完成。
- `fs.watch` 每连接一个集合、全量替换：各功能导出自己的监听路径，由总管合并登记。
- 新任务卡从 T41 起编号，完成并验收后从 `docs/tasks/` 移除，并在本页 §1 登记。
