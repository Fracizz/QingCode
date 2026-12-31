## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。

**QingCode Hub 服务器** 新旧版本可互通。要解决手机偶尔「读取项目失败」的问题，请同时升级 Hub 服务器和电脑版。

- 排队消息可以拖动调整发送顺序，电脑、手机和 Claude 终端聊天都支持。
- 未设置过 Claude 对话模式时，电脑和手机默认使用终端聊天。
- Windows 和 Android 可分别开关冷启动检查与定期检查更新，定期检查可选每天、每三天或每周。自动检查每 24 小时最多一次，手动检查不受限制。
- 电脑版看图页支持复制图片和图片另存为。
- Claude 终端聊天复制完整对话不再需要启用 SDK。技能名后直接写中文参数时会自动补空格。后台任务数不再计入页面更新监听。
- 移除 Codex 代码评审入口（`/review`），已有的评审记录仍可查看。未识别的斜杠命令改为点发送后提示，草稿保留。
- QingCode Hub 中继更快，并发连接上限提高。手机读取项目遇到网络失败时会自动补读一次。
- 手机连接页整理了配对指引和 Hub 入口，Hub 连接标明线路。
- 手机终端聊天发送中离开页面后继续投递。修复截图标签重复的问题，恢复连接时保留离线草稿。
- 更新弹窗下载中可改选发布镜像或 GitHub，电脑版和 Android 会中断当前下载并从新来源重下。
- 修复电脑版长表单中测试连接结果被遮挡的问题。

本版应用代码来自提交 `2a8adc81`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later.

**QingCode Hub server** Old and new versions work together. To fix the occasional "failed to load projects" error on mobile, upgrade both the Hub server and the desktop app.

- Queued messages can be dragged to change the send order, on desktop, mobile and in Claude terminal chat.
- If you have not chosen a Claude conversation mode, desktop and mobile now default to terminal chat.
- On Windows and Android, startup and periodic update checks can be turned off separately. Periodic checks can run daily, every three days or weekly. Automatic checks run at most once every 24 hours, and manual checks are not limited.
- The desktop image viewer can copy an image or save it as a file.
- Copying a full conversation from Claude terminal chat no longer requires the SDK. A space is now added when Chinese arguments follow a skill name directly. Page update watchers no longer count as background tasks.
- Removed the Codex code review entry point (`/review`). Existing review records remain viewable. Unrecognized slash commands are now reported when you send, and the draft is kept.
- The QingCode Hub relay is faster and allows more concurrent connections. Mobile retries once when loading projects fails on a network error.
- The mobile connection page has clearer pairing steps and Hub entry points, and labels Hub routes.
- Mobile terminal chat keeps delivering a message after you leave the page. Fixed duplicate screenshot labels, and offline drafts are kept when reconnecting.
- You can now switch between the release mirror and GitHub while an update is downloading. Desktop and Android stop the current download and restart from the new source.
- Fixed the connection test result being hidden on long forms in the desktop app.

The app code for this release comes from commit `2a8adc81`.
