## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。慢网优化、对话步骤用时和停止后台命令需要同时升级电脑版，连接旧版电脑时不生效或不显示。

**QingCode Hub 服务器** 本版没有改动 Hub 服务端程序，已部署的服务器无需升级。

- 手机版界面改版：对话页把审批和运行状态固定在输入框上方，并汇总本轮改动。对话列表、项目、用量和连接页同步调整，首屏能看到更多对话、待处理项和额度剩余。
- 电脑和 Android 可开启系统通知，在对话完成或等待处理时提醒，通知写明 Agent 与结果，正在查看的对话不提醒。默认关闭。
- 对话、文件与 Git 面板新增本轮改动审阅、步骤用时、审批差异预览、CSV/JSON 预览、Markdown 大纲和 Git 改动标记。
- Claude 终端聊天空闲时可停止后台命令，需要 Claude CLI `2.1.353` 或更高版本。思考强度改用 `/effort` 直接切换，带图的排队消息支持「侧边栏继续」。
- 手机在慢网下可接回长对话，减少重连和打开历史的流量。
- 手机对话列表支持一键已读并可撤销，项目支持模糊搜索，编辑带图消息时显示缩略图。
- 额度条改用下方的小三角标出窗口剩余时间，刚读过的缓存额度也会显示。
- 统一 Codex、Claude 和 Pi 的提问面板，标出推荐项。
- 选择 Windows 项目目录时默认避开 C 盘，并可切换磁盘。底栏资源面板显示 CPU 频率，软件更新设置并入「关于」页。
- 电脑版新增 Hub 首次接入指引，附可复制给 AI 的部署提示词。
- Markdown 文件预览补齐表格网格、代码高亮和标题分级，电脑版支持 README 内嵌的常用 HTML 排版，文件开头的元数据显示为代码块。
- 对话里的工具组不再随思考开始和结束来回闪动，较长的运行中命令悬停时限制提示高度。
- 手机输入框在正文中间输入 `/` 也能补全技能。
- 修复在终端输入后聊天误报未送达或残留旧提示、手机排队消息偶现不发送，以及排序列表里弹层被遮挡的问题。

本版应用代码来自提交 `7e4e5747`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later. The slow-network improvements, step durations and stopping background commands also need the updated desktop app. With an older desktop they have no effect or stay hidden.

**QingCode Hub server** The Hub server program is unchanged in this release, so deployed servers do not need an upgrade.

- Redesigned mobile interface. The chat page keeps approvals and running status above the input box and summarizes the changes in the current turn. The chat list, projects, usage and connection pages were updated to show more chats, pending items and remaining quota on the first screen.
- Desktop and Android can send system notifications when a chat finishes or needs your attention. Notifications name the agent and the result, and the chat you are viewing does not notify. Off by default.
- The chat, file and Git panels add a review of the current turn's changes, step durations, diff previews in approvals, CSV/JSON previews, Markdown outlines and Git change markers.
- Claude terminal chat can stop background commands while idle, which requires Claude CLI `2.1.353` or later. Reasoning effort now switches directly through `/effort`, and queued messages with images can be continued in a side chat.
- Mobile can rejoin long chats on slow networks, and uses less data when reconnecting and opening history.
- The mobile chat list can mark everything as read, with undo. Projects support fuzzy search, and editing a message with images shows thumbnails.
- Quota bars now mark the time left in each window with a small triangle below the bar, including for recently cached readings.
- Codex, Claude and Pi share one question panel layout that highlights the recommended option.
- Choosing a project folder on Windows avoids drive C by default and lets you switch drives. The status bar resource panel shows CPU frequency, and software update settings moved to the About page.
- The desktop app adds a first-time Hub setup guide with a deployment prompt you can copy to an AI assistant.
- Markdown file previews now show table grids, code highlighting and clear heading levels. Desktop previews support common HTML layout in READMEs, and front matter appears as a code block.
- Tool groups in chats no longer flicker as reasoning starts and stops, and hovering a long running command shows a height-limited tooltip.
- The mobile input box completes skills when you type `/` in the middle of a message.
- Fixed chats wrongly reporting undelivered messages or keeping stale hints after typing in the terminal, queued mobile messages occasionally not being sent, and dialogs in sortable lists being covered.

The app code for this release comes from commit `7e4e5747`.
