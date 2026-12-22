## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。在手机上从较早的回复分支、编辑后退回重发，需要同时升级电脑版，连接旧版电脑时沿用原有行为。

**QingCode Hub 服务器** 本版没有改动 Hub 服务端程序，已部署的服务器无需升级。

- 新增浏览器完整工作台：另一台电脑的浏览器可直接使用桌面界面，包括对话、文件编辑、Git 和终端。默认关闭，需要在电脑上为该设备单独授权并使用 HTTPS，权限等同于坐在这台电脑前。打开步骤见[网页版说明](https://github.com/Fracizz/QingCode/blob/next-v0.0.11/docs/web.md)。
- 网页版对话支持粘贴和拖入图片。
- 内置浏览器预览在切换界面时保持显示，并支持框选区域批注。
- Claude 终端聊天编辑消息后重发，会先退回到该消息之前，旧的一轮不再残留。只恢复对话，不改动文件，需要 Claude CLI `2.1.348` 或更高版本。
- Claude 终端聊天从较早的回复新建分支或打开侧边对话时，只继承到该轮为止的历史。
- 项目菜单按用途分组，新增「复制 Git 地址」，可列出多个远端和附加目录内的仓库。
- 文件标签右键可复制文件名、文件路径，并在资源管理器中定位。
- 「Claude 对话模式」移到「设置 → Agent」，已保存的选择不变。
- 窗口在前台且侧栏已标出新结果时，对话完成不再弹系统通知。通知缺少对话标题时会自动补查。
- 新对话遵循设置的默认 Agent。自动选中的 Agent 启动失败时，顺延到下一个可用的 Agent。
- 资源面板直接显示 CPU 核心数，Linux 虚拟机和 WSL 也能读到主频。
- 侧栏主机状态点加大并随字号缩放，去掉侧栏持续高亮。错误提示支持复制原始错误。
- 修复回复中相对目录下的文件无法打开、本轮改动审阅遗漏文件，以及读取失败时误报二进制文件的问题。

本版应用代码来自提交 `fd547f3e`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later. Branching from an earlier reply and rewinding before resending an edited message on mobile also need the updated desktop app. Older desktops keep the previous behavior.

**QingCode Hub server** The Hub server program is unchanged in this release, so deployed servers do not need an upgrade.

- New full workbench in the browser. A browser on another computer can use the desktop interface, including chats, file editing, Git and terminals. It is off by default, must be authorized per device on the host computer and requires HTTPS. Access is equivalent to sitting at that computer. See the [web guide](https://github.com/Fracizz/QingCode/blob/next-v0.0.11/docs/web.en.md) for setup steps.
- Web chats support pasting and dropping images.
- Built-in browser previews stay visible when you switch views, and you can annotate a selected region.
- Resending an edited message in Claude terminal chat first rewinds to before that message, so the old turn no longer remains. Only the conversation is restored and files are not changed. Requires Claude CLI `2.1.348` or later.
- Branching or opening a side chat from an earlier reply in Claude terminal chat now inherits history only up to that turn.
- The project menu is grouped by purpose and adds a command to copy Git URLs, covering multiple remotes and repositories in additional directories.
- Right-click a file tab to copy its name or path, or reveal it in the file manager.
- The Claude conversation mode setting moved to Settings → Agent. Saved choices are unchanged.
- Completed chats no longer trigger a system notification when the window is in the foreground and the sidebar already marks the new result. Missing chat titles in notifications are looked up automatically.
- New chats honor the default agent. If an automatically selected agent fails to start, the next available agent is used.
- The resource panel shows the CPU core count, and CPU frequency is now available on Linux virtual machines and WSL.
- Host status dots in the sidebar are larger and scale with the font size, and persistent sidebar highlighting was removed. Error messages let you copy the original error.
- Fixed files under relative directories in replies not opening, files missing from the turn change review, and misleading binary file notices after read failures.

The app code for this release comes from commit `fd547f3e`.
