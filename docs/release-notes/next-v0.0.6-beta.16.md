## 中文

**Android 与电脑版兼容性** 有强关联。手机上的终端与终端对话需要电脑版 `0.0.6-beta.16` 或更高版本。连接旧版电脑时，普通对话、文件和设置仍可使用，但终端入口不可用。请先升级配对的电脑，再更新 Android。

- 新增 Agent 终端对话模式：Codex、Claude 和 pi 可在终端里运行官方 CLI，并可在「设置 → 连接」按连接选择默认对话方式。侧栏列出终端中的会话，显示运行、待处理和有新结果状态，点击即可转到对应终端。
- 终端支持分屏、快捷键栏与快捷键管理、粘贴图片和附件、GPU 加速渲染，以及「添加到对话」填入 CLI 输入框。Claude 终端可跨项目预热，空闲的 Agent 终端会自动休眠。
- 手机可打开、上传图片到和批量关闭终端，终端标题与滚动条与电脑一致。
- 终端最大化时，侧栏高亮当前终端对应的会话。标题栏额度胶囊固定先显示 5 小时、再显示每周额度。
- 改进 Windows ConPTY 与终端输入响应，修复 iOS 手机网页版登录被来源校验拒绝的问题。

本版应用代码来自提交 `79b72c76`。

## English

**Android desktop compatibility** Strong dependency. Terminals and terminal conversations on mobile require desktop `0.0.6-beta.16` or later. With older desktops, chats, files, and settings keep working, but terminal entry points are unavailable. Update the paired desktop before updating Android.

- New agent terminal conversation mode: Codex, Claude, and pi can run their official CLIs in a terminal, and you can choose the default conversation mode per connection in Settings → Connections. The sidebar lists terminal sessions with running, pending, and new result states, and selecting one opens its terminal.
- Terminals support split panes, a shortcut bar with shortcut management, pasting images and attachments, GPU-accelerated rendering, and Add to Chat into the CLI input. Claude terminals can be prewarmed across projects, and idle agent terminals hibernate automatically.
- Mobile can open terminals, upload images to them, and close several at once. Terminal titles and scrollbars match desktop.
- When a terminal is maximized, the sidebar highlights the conversation for the current terminal. The title bar usage pill always shows the 5-hour limit before the weekly limit.
- Windows ConPTY and terminal input responsiveness are improved, and iOS mobile web sign-in is no longer rejected by the origin check.

The app code for this release comes from commit `79b72c76`.
