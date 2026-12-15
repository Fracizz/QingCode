## 中文

**Android 与电脑版兼容性** 有强关联。手机上的 Claude 终端聊天和 QingCode Hub 公网访问需要电脑版 `0.0.7-beta.67` 或更高版本。连接旧版电脑时，Codex 和 Pi 的普通对话、文件和设置仍可使用，但没有终端聊天，Claude 只能在终端中打开。请先升级配对的电脑，再更新 Android。

**升级前请留意：Claude 默认改用官方交互式 CLI。** 新建 Claude 对话默认在终端中打开。可在「设置 → 终端 → Claude 对话模式」按目标机选择「终端」「终端聊天」或「SDK」，想继续使用原来的对话页请选择「SDK」，旧设置不会自动启用它。

- 新增 Claude 终端聊天：在同一个 CLI 会话上切换聊天、终端和双窗视图，电脑和手机内容同步。支持排队、引导与插入、审批和提问卡片、切换模型与思考强度、技能、图片附件、编辑重发和创建分支。
- 上下文用量圆环与 Claude CLI 状态栏一致，按自动压缩窗口计算，用量详情同时列出模型完整窗口。
- 新增 QingCode Hub：可自行部署公网中继，手机不在同一局域网时也能连接电脑。此功能仍在验收中。
- 定时任务新增「额度预热」和「使用重置卡」。前者可定时启动 Codex 或 Claude 的五小时额度窗口，并在当天按间隔重复；后者在 Codex 重置卡过期前 1 分钟自动使用，需勾选确认。
- 新增项目组和项目附加目录：一个父目录下的多个仓库可归为一组，对话也可读写同一主机上的其他目录。还可导入本机 Codex 和 Cursor 中已有的项目。
- Claude 支持快速模式，开启前会提示费用。文件树显示 Git 状态。长对话重新打开和翻阅历史更快。
- 修复目标服务空闲升级后可能无法重连、断线后重复内容过多，以及搜索遇到特殊换行符时漏掉结果等问题。

本版应用代码来自提交 `deec18f1`。

## English

**Android desktop compatibility** Strong dependency. Claude terminal chat and QingCode Hub access on mobile require desktop `0.0.7-beta.67` or later. With older desktops, regular Codex and Pi chats, files, and settings keep working, but terminal chat is unavailable and Claude opens only in the terminal. Update the paired desktop before updating Android.

**Before you update: Claude now uses the official interactive CLI by default.** New Claude conversations open in the terminal. In Settings → Terminal → Claude conversation mode, choose Terminal, Terminal chat, or SDK for each target. To keep using the previous chat page, choose SDK; existing settings do not turn it on automatically.

- New Claude terminal chat: switch between chat, terminal, and split views of the same CLI session, in sync on desktop and mobile. It supports queued messages, steering and insertion, approval and question cards, model and effort switching, skills, image attachments, edit and resend, and branching.
- The context usage ring now matches the Claude CLI status line by measuring against the auto-compact window. Usage details also list the full model window.
- New QingCode Hub: host your own public relay so your phone can reach your computer from outside the local network. This feature is still being validated.
- Scheduled tasks add quota warm-up and reset credit tasks. Warm-up starts the Codex or Claude 5-hour window on schedule and can repeat during the day. Reset credit tasks use a Codex reset credit one minute before it expires, after you confirm.
- New project groups and extra project directories: group several repositories under one parent folder, and let conversations read and write other directories on the same host. You can also import existing projects from Codex and Cursor on this computer.
- Claude supports fast mode, with a cost notice before you turn it on. The file tree shows Git status. Reopening long conversations and browsing their history is faster.
- Fixed targets that could fail to reconnect after an idle server upgrade, excessive replay after a disconnect, and search results missed around special line separators.

The app code for this release comes from commit `deec18f1`.
