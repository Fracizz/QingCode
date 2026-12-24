## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。Codex 后台任务默认开启、`.agents/skills` 技能和新项目即时列出技能需要同时升级电脑版和目标 Server。

**QingCode Hub 服务器** 本版没有改动 Hub 服务端程序，已部署的服务器无需升级。

以下是 0.0.12 之后的改动，本版也包含 [0.0.12 的全部更新](https://github.com/Fracizz/QingCode/blob/next-v0.0.12/docs/release-notes/next-v0.0.12.md)。

- Claude 的 SDK 对话和终端聊天支持项目与用户的 `.agents/skills`，以 `/agents:技能名` 调用，需要 Claude CLI `2.1.356` 或更高版本。`.claude` 中已有的同名技能不重复加载。
- 修复刚加入的项目输入 `/` 找不到技能的问题。Claude 终端启动前也能列出技能，每次打开菜单都重新扫描，后加入的技能也能找到。pi 的项目技能仍在会话启动后出现。
- 修复添加项目选到上级目录时误建项目组、改动已有项目归属的问题。已添加的项目默认不勾选，并改为分别添加。
- Claude 终端聊天的新对话页改用与普通对话相同的输入框，可直接写首条消息、选模型和添加附件，启动失败时保留草稿。
- Claude 终端聊天的技能可带图片和文件发送，不再误报「请在终端中输入命令」。
- 目标繁忙、网络延迟高或短暂断线时，Claude 终端聊天继续等待提交结果，不再误报未送达。停止后台任务和编辑历史消息不再因画面刷新而失败。
- Claude 终端切换模型或思考强度时，重读历史的确认框可直接在聊天卡片里选择。
- 同一主聊可以打开多个侧边对话。
- Codex 后台任务默认开启，可直接查看和停止，仍可按目标关闭。手机点状态条可打开后台任务或子代理。
- 交付卡片改名为「对话概览卡片」，统计整个对话的文件改动，发新消息后不再清空。
- 看图窗口、输入框图片和排队缩略图支持右键复制、另存和复制路径。
- 手机输入框顶部的拖拽短横线平时隐藏，只在进入新建对话时短暂提示。
- 空闲的 Claude 终端自行刷新界面时不再重置休眠计时，可按设定时长休眠。
- 更新桌面图标，深色任务栏和壁纸上轮廓更清楚。

本版应用代码来自提交 `4894e7315`。安装包未做代码签名，Windows 可能显示安全提示。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later. Codex background tasks being on by default, `.agents/skills` support and listing skills right away in new projects need the updated desktop app and target server.

**QingCode Hub server** The Hub server program is unchanged in this release, so deployed servers do not need an upgrade.

These are the changes since 0.0.12. This release also includes [everything in 0.0.12](https://github.com/Fracizz/QingCode/blob/next-v0.0.12/docs/release-notes/next-v0.0.12.md).

- Claude SDK chats and terminal chats now support project and user skills in `.agents/skills`, called as `/agents:skill-name`. This requires Claude CLI `2.1.356` or later. Skills with the same name in `.claude` are not loaded twice.
- Fixed skills not being found when typing `/` in a project you just added. Skills are listed before the Claude terminal starts, and each time you open the menu they are scanned again, so skills added later also appear. Project skills for pi still appear after a session starts.
- Fixed adding a parent directory creating an unwanted project group and changing where existing projects belong. Projects you already added are now unchecked by default, and projects are added separately.
- The new chat page for Claude terminal chat uses the same input box as other chats, so you can write the first message, choose a model and add attachments. The draft is kept if startup fails.
- Skills in Claude terminal chat can be sent with images and files, and no longer show a mistaken prompt to enter the command in the terminal.
- When the target is busy, latency is high or the connection drops briefly, Claude terminal chat keeps waiting for the result instead of reporting that the message was not delivered. Stopping background tasks and editing earlier messages no longer fail because of screen refreshes.
- When switching the model or effort in a Claude terminal, the confirmation about rereading history can be answered from a chat card.
- One main chat can have several side chats open.
- Codex background tasks are on by default, so you can view and stop them right away. They can still be turned off per target. On mobile, tap the status strip to open background tasks or subagents.
- The delivery card is now the conversation overview card. It counts file changes across the whole conversation and is no longer cleared when you send a new message.
- Images in the viewer, the input box and queued thumbnails can be copied, saved, or have their path copied from the context menu.
- On mobile, the drag handle above the input box stays hidden and appears briefly only when you start a new chat.
- Idle Claude terminals that refresh their own screen no longer reset the sleep timer, so they sleep after the time you set.
- Updated the desktop icon, with a clearer outline on dark taskbars and wallpapers.

The app code for this release comes from commit `4894e7315`. The installer is not code signed, so Windows may show a security prompt.
