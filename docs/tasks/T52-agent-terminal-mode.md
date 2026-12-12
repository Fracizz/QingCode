# T52 Agent 终端对话模式与终端增强

在 daemon 托管的终端里运行用户自己安装的官方交互式 CLI（Codex、Claude、pi），按「连接 × Agent」设置默认对话方式（对话或终端），并补齐终端粘贴附件、编辑长文本、导出文本等交互。电脑与手机可互相接管同一个 Agent 终端。合规边界见 [Agent 适配规范 §2.2](../agent-adapters.md#22-终端对话模式)，交互参考 orca 与 `origin/archive/rust-tauri` 分支。界面行为见[双端能力对齐](../client-capabilities.md)的「终端对话模式」「终端附件与长文本」两行。

## 实现范围

- **协议与 server**：`term.open` 可带 `agent`（类型、设置里的路径与配置目录、`from` 续接、`fork` 分支），`TermInfo.agent` 回报 Agent 类型和预设会话 id。官方参数集中在 `packages/protocol/src/agentTerminal.ts`，启动计划在 `packages/server/src/terminal/agentLaunch.ts`。POSIX 在登录 Shell 里运行，Windows 用 PowerShell `-NoExit` 的 `&` 调用，CLI 退出后留在 Shell。所有终端剔除继承的 Agent 会话环境变量。
- **设置**：「设置 → 终端」按目标机保存。Claude 对话模式按目标选择终端、终端聊天或 SDK，其他 Agent 在「在终端中打开」勾选（`AgentPrefs.conversationMode`，只存与默认不同的值；默认 Claude 为终端、Codex 与 pi 为对话，见 `DEFAULT_AGENT_CONVERSATION_MODES`）；「终端预热」开关（`AppSettings.terminalPrewarm[targetId]`，只存开启）。
- **电脑入口**：`features/terminal/agentConversation.ts` 的 `startConversation` 统一分流 Ctrl+N、侧栏、顶栏菜单、项目「新对话」和命令面板。终端面板「＋」旁下拉菜单启动任一已启用 Agent，标签显示 Agent。侧栏对话菜单「在终端中继续」以 `from` + `fork` 打开终端；支持结构化对话的 Agent 终端标签栏「在对话中继续」调用官方 `thread/fork`，Codex 按终端启动后更新的最新同类会话匹配。
- **电脑终端增强**：粘贴剪贴板文件或截图、拖入文件（远程目标上传到 `.qingcode/terminal-paste/<批次>/`，本机直接用原路径），大段粘贴询问，长文本面板，导出纯文本，Agent 终端 `Shift+Enter` 换行（Claude、Codex 发 `Esc+CR`，pi 发 CSI-u）。
- **终端预热**：桌面 `useTerminalPrewarm` 在当前项目、设置或连接变化时调用 `term.prewarm` 声明一个 Shell 加勾选的 Agent，每 5 分钟续期，离开项目或关闭时撤销。daemon（`packages/server/src/terminal/prewarm.ts`、`manager.ts`）维护隐藏终端：不出现在 `term.list`、不可按 id 操作；`term.open` 规格一致时直接领取（沿用调用方指定的 `termId`，按请求尺寸 resize，`startedAt` 取领取时刻，保留 Claude 预设会话 id），随后补位；最多 2 个项目，10 分钟未续期过期，异常退出按 30 秒、2 分钟、5 分钟重试。任何领取失败都回退为正常启动。桌面连接已开启预热的 Windows 目标时，在连接就绪后通过 `term.prewarm` 的 `scope: connection` 提前准备 Claude，尚未选项目时也能开始。该声明省略 cwd，只允许一个 Claude 或撤销。旧 daemon 拒绝连接声明时，桌面仍在选中项目后发送原有项目声明。非 Windows 目标只处理项目声明。Claude 跨项目预热时，daemon 在 `~/.qingcode/cli-prewarm` 启动（专用目录首次信任提示自动确认一次，登录类提示不代答），启动满 2 秒且输出静止后可领取。识别到 Claude 的输入提示符时静止 300 毫秒即可，其他可见输出仍等待 1 秒。Windows ConPTY 收到匹配的 SessionStart 后，按输入提示符首次出现时间计算这 300 毫秒，避免状态栏重绘反复推迟领取。首次声明后立即打开时也会等待专用目录和预热进程就绪。任一项目的 Claude 终端领取时先输入 `/cd <目录>` 再回车，见到「Moved to <目录>」才交给用户，5 秒未确认就结束该进程在目标目录正常启动。目录含空白或引号时不走跨项目领取。连接和项目全部撤销声明 15 秒后才结束，切换项目不重启。Codex、pi 仍按项目预热。
- **手机**：网关 `mobile.term.open` 可带 `agent`，`mobile.term.list` 与后续操作可接管同项目 Agent 终端，`mobile.term.upload` 写入同一粘贴目录（单文件 700 KB）。新建对话按默认方式分流，根部 `TerminalLauncher` 打开全屏终端页；对话操作「在终端中继续」；终端「＋」可选 Agent；终端操作「上传图片或文件」把路径追加到草稿。

### Claude 终端聊天与可选 SDK

- `terminalView` 缺省为 `terminal`，`chat` 为同一 PTY 的聊天界面，`sdk` 为独立结构化对话。SDK 只在 `codex.open` 时显式启用，按目标保存，手机网关从电脑设置注入。选择 SDK 后不预热 Claude 终端，不影响已经运行的终端。

- 目标机在 `TermInfo` 声明 `terminalChat`，客户端按目标、终端和 Claude 会话 ID 绑定。默认视图由电脑的 `AgentPrefs.terminalView` 保存，缺省为 `terminal`。手机读取同一偏好。手动切换仅改变当前视图，保留 xterm 解析、草稿与滚动位置。旧目标仍使用原终端。
- `term.chatRead` 只从已绑定的会话和配置目录读取分页历史，按游标追读新增内容。工具结果合并到工具卡片。聊天更新以 CLI 写入记录为准，实时字符输出仍可在终端中看。手机的 `mobile.term.chatRead` 和 `mobile.term.chatInput` 沿用项目终端授权。
- 发送前检查会话 Hook 和空输入框。按图片、正文的顺序分次粘贴，看到回显后才发回车。收到提交事件后清草稿。输入被另一端接管、界面无法识别或提交未确认时不自动重试。运行中可发 Esc。模型、权限和常用斜杠命令使用独立的 `command` 动作，经白名单和回显核验后提交。CLI 本地命令不依赖提问回执。桌面就地展开终端，手机进入全屏终端。审批、登录、项目信任与提问始终由用户本人处理。没有 Hook 时聊天仅可阅读。
- 验收时在电脑和手机交替接管同一 Claude 会话，核对终端 ID、历史、长文本和图片。检查审批期间聊天不可提交，终端手动输入不被覆盖，断线和切会话后不重复提交。验证其他 Agent、普通 Shell 和旧目标没有新增入口。

## 已知限制与假设

- 从已有会话创建终端分支时，Claude 2.1.76 及以上、pi 0.78.0 及以上启动时把「原标题（分支）」写入新会话；侧栏与标签在会话进入列表后跟随 Agent 保存的名称。Codex、旧版和版本未知时沿用各 Agent 默认命名。Windows 批处理垫片的命令特殊符号以全角字符传入，以免被当作命令解释。
- 新建对话的草稿里切换 Agent 不会改走终端，需要在终端面板「＋」菜单里启动。
- 手机终端里没有「在对话中继续」，从终端转对话只在电脑上提供。
- Codex 终端转对话靠时间匹配：同一项目里终端启动后又有其他 Codex 会话更新时可能选错，界面以新对话的内容为准。
- 侧栏只标出当前连接上的 Agent 终端，并且只定期刷新当前项目的对话列表；其他项目的终端会话在切换到该项目后出现。CLI 退出后 Shell 仍在时，该行仍按「在终端中运行」处理，关闭终端标签后恢复为普通对话。Codex 终端按「终端启动后同目录最早新建、未被认领、且本客户端未在对话中打开过」的会话认领，认领后不变。
- 长文本面板只在终端开启括号粘贴（bracketed paste）时填入多行；普通 Shell 不支持时提示复制后手动粘贴。

## 自动化验收

在仓库根运行：

- `pnpm --filter @qn/desktop typecheck`
- `pnpm exec tsc -p apps/mobile/tsconfig.json`、`pnpm exec tsc -p packages/server/tsconfig.json`、`pnpm exec tsc -p packages/codex-client/tsconfig.json`
- `pnpm exec vitest run`（含 `packages/server/src/terminal`、`apps/desktop/src/backend/mobile`、`apps/desktop/src/renderer/src/features/terminal`、`apps/mobile/web/src/terminalLaunch.test.ts` 与 i18n 覆盖）
- `pnpm --filter @qn/mobile build:web`

## 实机验收

每项在本机 Windows、Linux SSH 两类目标上各做一遍；涉及手机的项目再用 Android 或 iPhone Safari 做一遍。三种 Agent 需事先在目标机上用官方程序登录。

1. **默认对话方式**
   - 在本机与 SSH 连接上分别把 Claude 设为终端、Codex 保持对话。重启 QingCode 后设置仍在，另一个连接不受影响。
   - 用 Ctrl+N、侧栏「新对话」、项目行「新对话」、命令面板「新对话」各试一次：Claude 打开终端面板并启动官方 CLI，标签显示 Claude 图标；Codex 进入对话草稿。
   - 选择「终端聊天」后验证模型、权限、斜杠菜单和审批。选择「SDK」后同样的入口回到草稿，验证模型、审批、原生命令、历史与侧聊。切回终端后确认新建不再调用 SDK。
   - 在聊天 A 中打开 Agent 终端，切到同项目的聊天 B，确认面板默认收起且手动打开也看不到聊天 A 的标签。返回聊天 A 确认接回原终端。
2. **三种 Agent 启动**
   - 终端面板「＋」旁菜单分别启动 Codex、Claude、pi，确认看到的是官方 CLI 自己的界面，`/exit` 或 Ctrl+D 退出后留在 Shell。
   - Windows 上用 npm 安装的 `.cmd` 版本能启动；设置里填写的程序路径与配置目录生效（例如自定义 `CLAUDE_CONFIG_DIR` 下登录的账号显示正确）。
   - 在 Agent 终端退出 CLI 后执行 `env`（Windows 用 `Get-ChildItem env:`），确认没有 `CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CODEX_THREAD_ID`。
   - 在设置里关闭某个 Agent 后，菜单不再列出它，手机也无法启动它。
3. **对话 → 终端**
   - 对一个已有几轮内容的 Claude 对话，在侧栏菜单选「在终端中继续」。CLI 里能看到之前的上下文；在 CLI 里再发一条消息后，原对话不出现这条消息。
   - Codex、pi 各做一次。手机对话操作「在终端中继续」同样验证一次。
   - Claude、pi 用上述支持版本分别从电脑和手机启动分支。侧栏刷新、退出并重新打开后，原会话仍显示原标题，新会话显示「原标题（分支）」。在 CLI 中手动为新会话改名后，两端刷新应跟随新名称。
   - 在手机的项目对话列表中，从正在终端里运行的会话的「⋯」菜单选「在终端中创建分支」。确认打开同一项目下的新终端、可见已保存的上下文，并能切回原终端。再对已退出的终端会话验证一次，关闭电脑的手机项目终端开关后确认菜单隐藏该操作。
4. **终端 → 对话**
   - 在 Claude 终端里对话两轮，点击「聊天」，确认仍在同一终端、上下文完整且可继续发送，再切回「终端」查看新消息。
   - Codex：终端里发一条消息后再点，确认匹配到的是这个终端的会话；在终端里尚未发消息时点击，提示先发送一条消息。
   - pi 同样验证一次。
5. **电脑与手机互相接管**
   - 电脑启动 Claude 终端，手机进入同一项目的终端列表，能看到标注为 Agent 终端的这一项并接入；两端交替输入，输出同步，后接入的一端按自己的尺寸重绘。
   - 手机新建对话时选择设为终端的 Agent，确认直接打开全屏终端并启动 CLI；电脑切到项目草稿页并展开终端面板后能看到并接管这个终端。
   - 手机在同一项目开的普通 Shell 不出现在其他手机的列表里。另一个项目的手机看不到这些终端。
   - 电脑关闭「手机连接 → 项目终端」后，手机立即失去访问，新建对话退回对话并注明原因。
6. **附件与长文本（电脑）**
   - 在 SSH 终端的 Claude CLI 输入框里分别：粘贴截图、粘贴资源管理器或 Finder 里复制的多个文件、拖入一个文件和一个文件夹。确认文件上传到项目 `.qingcode/terminal-paste/<批次>/`，`git status` 不显示该目录，CLI 输入框里出现转义正确的路径且没有自动发送，文件夹被跳过并提示。
   - 在本机目标重复，确认直接粘贴原路径、不上传。
   - 路径含空格或括号时，Codex 和 Claude 都能正确识别为一个文件。
   - 粘贴 600 行文本出现询问：「直接粘贴」完整粘贴；「存为文件后粘贴路径」上传为 `.txt` 并粘贴路径；「取消」不写入。
   - 「编辑长文本」：拖动、调整大小后关闭再打开位置保留；切换标签再回来草稿仍在；添加附件把路径插到光标处；在 Claude CLI 中 Ctrl+Enter 填入多行不自动发送；在普通 bash 中多行填入给出提示。
   - Agent 终端 `Shift+Enter` 在 Claude、Codex、pi 输入框里都只换行不发送；普通 Shell 中行为不变。
   - 「导出终端内容…」保存后用纯文本编辑器核对，内容包含回滚历史，不含颜色控制符。
7. **附件（手机）**
   - 终端操作「上传图片或文件」上传一张照片和一个文本文件，路径追加到草稿，按发送后才写入终端。
   - 选择超过 700 KB 的文件时提示超限，其他文件照常上传。
   - 连续上传两次，第二次不因 `.gitignore` 已存在而失败。
   - 打开空草稿时确认只有一行。输入换行和长段落确认逐行增至 3 行，后续内容可在框内滚动，发送成功或清空后恢复一行。
   - 用普通终端验证滑动、拖动历史滑块和一键到顶、到底。用 Claude Code 的全屏视图验证上下滑动、翻页按钮和变速滑块，松手后立即停止发送滚轮。用 Codex 和 pi 各复测一次，核对按终端模式启用滚轮或备用屏翻页。
8. **终端预热**
   - 在 SSH 连接上开启「终端预热」并勾选 Claude 在终端中打开，切到项目后等待几秒，新建普通终端和 Claude 终端，确认几乎立即可输入，Claude 界面已就绪；随后在目标机 `ps` 中能看到补位的新进程。
   - Claude 预热进程还在启动时，从电脑和手机同时打开同一配置的 Claude 终端。一个请求等待预热，其余请求直接在项目目录启动，避免逐个等待预热补位。
   - 预热的 Claude 终端里发第一条消息后，切换到「聊天」能找到对应会话。
   - 手机在该项目新建 Claude 终端，同样立即可用，电脑在项目草稿页的终端列表能看到并接管。
   - 在已开启预热的 Windows 目标上，连接就绪后先不选项目，待 Claude 启动后再选项目并立即打开。确认复用同一进程。切换项目后原项目的 Shell 和按项目预热的 Agent 结束。所有声明撤销后，跨项目 Claude 宽限 15 秒结束。客户端停止续期 10 分钟后声明过期。
   - 切换到另一个项目后立即新建 Claude 终端，右键终端标签确认菜单顶部显示「预热成功」，标题栏目录为新项目。`/cd` 之后发第一条消息，切换到「聊天」能在新项目下找到该会话。正常启动或领取失败后回退的终端没有该标记。
   - 预热进程除专用目录的信任确认和领取时的 `/cd` 外不收到任何输入，领取后输入框为空，没有提交提示词。
   - 旧版目标 Server 上开启预热不报错，终端照常打开。
9. **合规核对**
   - 全程确认 QingCode 没有代按回车或注入提示词：启动、续接、粘贴、填入后都需用户自己在 CLI 里提交。
   - 没有写入或修改 `~/.claude/settings.json`、目录信任文件和 Codex、pi 的配置；CLI 启动参数不含 `--dangerously-*`、`bypassPermissions`。
   - 审批只在 CLI 里由用户操作。
