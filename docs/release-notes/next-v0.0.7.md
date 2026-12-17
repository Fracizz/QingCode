## 中文

**Android 与电脑版兼容性** 有强关联。手机上的 Claude 终端聊天和 QingCode Hub 公网访问需要电脑版 `0.0.7` 或更高版本。连接 `0.0.6` 等旧版电脑时，Codex 和 Pi 的普通对话、文件和设置仍可使用，但没有终端聊天，Claude 只能在终端中打开。请先升级配对的电脑，再更新 Android。

**升级前请留意：Claude 默认改用官方交互式 CLI。** 新建 Claude 对话默认在终端中打开。可在「设置 → 终端 → Claude 对话模式」按目标机选择「终端」「终端聊天」或「SDK」，想继续使用原来的对话页请选择「SDK」，旧设置不会自动启用它。

- 新增 Claude 终端聊天：在同一个 CLI 会话上切换聊天、终端和双窗视图，电脑和手机内容同步。支持实时显示回复、排队、引导与插入、审批和提问卡片、计划审批、切换模型与思考强度、技能、图片附件、编辑重发和创建分支。
- Claude 模型列表从目标机的 CLI 读取，显示完整版本，CLI 更新后新模型自动出现。Claude 支持快速模式，开启前会提示费用。
- 上下文用量圆环与 Claude CLI 状态栏一致，按自动压缩窗口计算，用量详情同时列出模型完整窗口。
- 新增 QingCode Hub：可自行部署公网中继，手机不在同一局域网时也能连接电脑。此功能仍在验收中。
- 定时任务新增「额度预热」和「使用重置卡」，提示词输入 `/` 可选择技能。任务列表直接显示周期与上次结果。
- 新增项目组和项目附加目录，可导入本机 Codex 和 Cursor 中已有的项目，并可跨主机批量管理项目。
- 新手引导改为三步，设置支持导出和导入配置。
- 回复可复制为图片，文件预览可复制全文，输入框新增右键编辑菜单。点击含脚本的 HTML 链接可直接运行。文件树显示 Git 状态。
- 长对话重新打开、翻阅历史和下载文件更快。
- 修复目标服务升级后或 Windows 状态目录丢失后可能无法重连、断线后重复内容过多、排队消息未发送，以及搜索遇到特殊换行符时漏掉结果等问题。

本版应用代码来自提交 `52f6f80d`。

## English

**Android desktop compatibility** Strong dependency. Claude terminal chat and QingCode Hub access on mobile require desktop `0.0.7` or later. With older desktops such as `0.0.6`, regular Codex and Pi chats, files, and settings keep working, but terminal chat is unavailable and Claude opens only in the terminal. Update the paired desktop before updating Android.

**Before you update: Claude now uses the official interactive CLI by default.** New Claude conversations open in the terminal. In Settings → Terminal → Claude conversation mode, choose Terminal, Terminal chat, or SDK for each target. To keep using the previous chat page, choose SDK; existing settings do not turn it on automatically.

- New Claude terminal chat: switch between chat, terminal, and split views of the same CLI session, in sync on desktop and mobile. It supports live replies, queued messages, steering and insertion, approval and question cards, plan approval, model and effort switching, skills, image attachments, edit and resend, and branching.
- The Claude model list is read from the CLI on the target and shows full versions, so new models appear after a CLI update. Claude supports fast mode, with a cost notice before you turn it on.
- The context usage ring now matches the Claude CLI status line by measuring against the auto-compact window. Usage details also list the full model window.
- New QingCode Hub: host your own public relay so your phone can reach your computer from outside the local network. This feature is still being validated.
- Scheduled tasks add quota warm-up and reset credit tasks, and typing `/` in a prompt lets you pick a skill. The task list shows each schedule and its last result.
- New project groups and extra project directories. You can also import existing Codex and Cursor projects from this computer and manage projects in bulk across hosts.
- Onboarding now takes three steps, and settings can be exported and imported.
- Copy replies as images, copy full text from file previews, and use the new right-click edit menu in the composer. HTML links that contain scripts now run when clicked. The file tree shows Git status.
- Reopening long conversations, browsing their history, and downloading files are faster.
- Fixed targets that could fail to reconnect after a server upgrade or after losing the Windows state directory, excessive replay after a disconnect, queued messages that were not sent, and search results missed around special line separators.

The app code for this release comes from commit `52f6f80d`.
