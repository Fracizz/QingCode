# T52 Agent 终端对话模式与终端增强

在 daemon 托管的终端里运行用户自己安装的官方交互式 CLI（Codex、Claude、pi），按「连接 × Agent」设置默认对话方式（对话或终端），并补齐终端粘贴附件、编辑长文本、导出文本等交互。电脑与手机可互相接管同一个 Agent 终端。合规边界见 [Agent 适配规范 §2.2](../agent-adapters.md#22-终端对话模式)，交互参考 orca 与 `origin/archive/rust-tauri` 分支。

## 已完成（`feat/agent-terminal-mode`）

- **协议**：`TermOpenParams.agent`、`TermInfo.agent`，三种 Agent 的官方续接与分支参数集中在 `packages/protocol/src/agentTerminal.ts`。`AGENT_CAPABILITIES.*.terminalMode` 三家均为 true。
- **server 启动**：`packages/server/src/terminal/agentLaunch.ts` 校验参数、解析可执行文件，按平台拼启动命令。POSIX 在登录 Shell 里运行，CLI 退出后留在 Shell。Windows 用 PowerShell `-NoExit` 的 `&` 调用，兼容 `.cmd`。Claude 与 pi 新建时预设会话 id 并回填到 `TermInfo.agent.sessionId`。所有终端都剔除继承的 Agent 会话环境变量。
- **设置**：`AgentPrefs.conversationMode` 按目标 × Agent 保存，只存 `terminal`，后端与渲染端的白名单都已接入。
- **手机网关**（`apps/desktop/src/backend/mobile/terminals.ts`）：
  - `mobile.term.open` 可带 `agent`，路径和配置目录沿用电脑设置。Agent 在电脑上已关闭时拒绝启动。
  - `mobile.term.list` 和后续操作可接管同项目的 Agent 终端，这些终端可能由电脑或其他手机启动。普通 Shell 仍只属于启动它的设备。
  - 新增 `mobile.term.upload`，已加入白名单。它把文件写到项目 `.qingcode/terminal-paste/<时间戳>/`，同时写入 `.gitignore`，单文件上限 700 KB。
  - `mobile.agents` 下发 `conversationMode`、`agentTerminals`、`terminalEnabled`。手机端已有解析函数 `agentConversationMode`，但还没有界面调用它。

## 未完成

半成品快照在分支 `wip/agent-terminal-ui`，未经评审，不能直接合并，只能挑选后使用。

1. **电脑新建对话入口**：`startDraft` 按默认对话方式分流。设为终端时，在终端面板打开该 Agent，标签显示 Agent 名。终端面板「＋」菜单可新建普通终端或任一 Agent 终端，由 `dockState` 携带 `agent` 并在 `term.open` 时补齐 runtime。半成品：`agentConversation.ts`、`dockState.ts`、`store/codex.ts` 的 `defaultAgentFor`。
2. **设置界面**：「设置 → Agent」每个 Agent 下增加「默认对话方式」下拉框。半成品在 `AgentSection.tsx`，需与第 1 项同时上线，避免出现无效设置。
3. **对话与终端互切**：
   - 侧栏对话菜单增加「在终端中继续」，以 `from` 加 `fork` 分支出终端会话。
   - 终端标签栏增加「在对话中继续」，对话侧用官方 `thread/fork` 分支。Codex 无法预设 id，用 `thread/list` 按 cwd 和启动时间匹配。
   - 两侧都不能同时写同一个会话。
4. **电脑终端增强**：
   - 粘贴剪贴板文件或截图、拖入文件。远程目标先上传到 `.qingcode/terminal-paste/`，本机直接用原路径，再按 Shell 类型转义后粘贴路径。
   - 超过 32 KB 或 500 行的粘贴询问是否存为文件。
   - 右键「编辑长文本」打开编辑面板，草稿按终端保存，填入后不自动回车。
   - 「导出终端内容…」保存纯文本。
   - Agent 终端中 `Shift+Enter` 换行。
   - 已知阻塞：`main/terminalClipboard.ts` 按旧版同步剪贴板 API 编写，Electron 45 的 `clipboard` 已改为异步 W3C 风格，没有 `readBuffer`、`readImage`，读取剪贴板文件和图片需要改写。另外 `TerminalView.tsx` 调用了不存在的 `session.focus()`。
5. **手机界面**：
   - 新建对话按 `agentConversationMode` 分流到终端。电脑未开启手机终端时退回对话并提示。
   - 终端列表标出 Agent 终端，可直接接管。
   - 对话与终端之间可互切。
   - 终端工具栏增加上传图片或文件，上传后把路径粘贴进终端，不自动发送。
6. **文档**：界面完成后在[双端能力对齐](../client-capabilities.md)补「终端对话模式」「终端附件与长文本」两行，注明平台差异。同时更新能力矩阵中 `terminalMode` 行的完成状态。

## 自动化验收

- `pnpm --filter @qn/desktop typecheck`、`pnpm exec tsc -p apps/mobile/tsconfig.json`、`pnpm exec tsc -p packages/server/tsconfig.json` 无错误。
- `pnpm exec vitest run packages/server/src/terminal apps/desktop/src/backend apps/mobile/web/src packages/codex-client/src/i18n` 全部通过，新增文案已登记英文。
- `pnpm --filter @qn/mobile build:web` 成功。

## 实机验收

1. **默认对话方式**：在本机、Linux SSH、Windows 三个连接上分别为某个 Agent 设置不同的默认方式。确认设置按连接 × Agent 独立保存，重启应用后仍保留，未设置的 Agent 默认走对话。
2. **三种 Agent 启动**：
   - 在设为终端的连接上新建 Claude、Codex、pi 对话，确认终端里出现的是官方 CLI 自己的界面，退出 CLI 后留在 Shell。
   - Windows 上 npm 安装的 `.cmd` 版本能正常启动。
   - 设置中填写的路径和配置目录生效，例如自定义 `CLAUDE_CONFIG_DIR` 下登录的账号。
   - 在 CLI 里查看环境，确认没有继承 `CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`。
3. **会话续接与分支**：
   - 从已有 Claude 对话选择「在终端中继续」，在 CLI 中确认上下文已带入，原对话未被改写。
   - 在终端里对话几轮后选择「在对话中继续」，确认对话视图出现新分支，内容截至分支点。
   - Codex 和 pi 各做一次，Codex 重点核对匹配到的会话是否正确。
4. **电脑与手机互相接管**：
   - 电脑启动 Claude 终端后，手机进入同一项目的终端列表，确认能看到并接入，输入和输出双向同步。
   - 手机新建一个 Agent 终端，确认电脑终端面板能看到并接管。
   - 两端交替输入，后接入的一端按自己的窗口尺寸重绘。
   - 电脑关闭手机终端开关后，手机立即失去访问。
   - 另一个项目的手机看不到这些终端。
5. **附件与长文本**：
   - 电脑在本机和 SSH 终端里分别粘贴截图、粘贴从资源管理器或 Finder 复制的多个文件、拖入文件。确认远程目标上传到 `.qingcode/terminal-paste/`，该目录被 Git 忽略，CLI 输入框收到转义正确的路径且没有自动发送。
   - 粘贴超过 500 行的文本时出现询问。
   - 用「编辑长文本」写多行内容填入，确认不自动回车。
   - 导出终端内容，用纯文本编辑器核对，不含颜色控制符。
   - 手机上传一张照片和一个文件，确认路径粘贴进终端。上传超过 700 KB 的文件时提示超限。
6. **合规核对**：全程确认 QingCode 没有代按回车或注入提示词，没有写入 `~/.claude/settings.json` 和目录信任文件，没有默认附带 `--dangerously-*` 参数。审批只在 CLI 里由用户操作。
