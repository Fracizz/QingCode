## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。在手机上跳过 Codex 异步提问，需要同时升级电脑版和目标 Server，旧版会提示更新。

**QingCode Hub 服务器** 本版没有改动 Hub 服务端程序，已部署的服务器无需升级。

- 取消同时运行 32 个终端的上限。目标 Server 升级到本版后生效。
- 编辑已发消息时可粘贴图片，与原图和正文一起重发。桌面版和手机网页版可用，Android App 暂不支持在编辑时加图。
- Android 改为应用内相机扫码，扫码或粘贴配对信息后直接连接。QingCode Hub 新增三步接入引导。
- 两端可拖动调整输入框高度，终端聊天可选择宽度。
- 本机服务预览入口进入聊天顶栏，可在多个服务间选择。修复 SSH 转发网页首次访问被误拦的问题。
- Codex 受理回答后提问面板立即收起，异步提问可以跳过。手机在提问面板打字时，提交按钮固定在键盘上方。
- Claude 终端聊天可直接确认是否信任目录，对话行新增「仅关闭终端」。
- Claude 终端侧聊的划词引用改为可编辑卡片。排队的技能可以引导到本轮，只能由用户直接调用的技能除外。
- 文件标签右键可在系统文件管理器中显示本机文件，包括当前项目以外的文件。
- 交付卡片点「审阅」直接打开源代码管理，可接着暂存和提交。
- 自定义 Agent 程序路径支持 `~/…` 和相对路径，以目标机的用户主目录为准。
- 检测到旧版 QingCode 的连接或项目时才提示导入。
- 统一按钮、动效和配色层次，顶栏只显示需要处理的状态。设置分区「移动端访问」「连接」改名为「远程访问」「远程连接」。
- 修复 SSH 连接的 Linux 和 macOS 主机使用 nvm、fnm 或 Volta 时，可能找不到 Node 或 Agent 的问题。
- 修复终端审批有时不显示卡片，以及点按滚动区域后用按键滚动误显示焦点框的问题。

本版应用代码来自提交 `e4851e7c`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later. Skipping asynchronous Codex questions on mobile also needs the updated desktop app and target server. Older versions prompt you to update.

**QingCode Hub server** The Hub server program is unchanged in this release, so deployed servers do not need an upgrade.

- Removed the limit of 32 concurrent terminals. This takes effect once the target server is updated to this release.
- You can paste images while editing a sent message and resend them with the original images and text. Available on desktop and in the mobile web app. The Android app does not support adding images while editing yet.
- Android now scans pairing codes with an in-app camera, and connects right after you scan or paste pairing details. QingCode Hub setup has a new three-step guide.
- Drag to resize the message input on desktop and mobile, and choose the width of terminal chats.
- Local service previews open from the chat header, with a choice of services. Fixed web pages forwarded over SSH being blocked on first visit.
- The question panel closes as soon as Codex accepts an answer, and asynchronous questions can be skipped. On mobile, the submit button stays above the keyboard while you type an answer.
- Claude terminal chat lets you confirm whether to trust a directory, and chat rows add an action to close only the terminal.
- Quoted selections in Claude terminal side chats are now editable cards. Queued skills can steer the current turn, except skills that only you can run.
- The file tab context menu can reveal local files in the system file manager, including files outside the current project.
- Review on the delivery card opens source control directly, so you can continue to stage and commit.
- Custom agent executable paths accept `~/…` and relative paths, resolved from the home directory on the target.
- The prompt to import from the previous QingCode app appears only when its connections or projects are detected.
- Buttons, motion and color layers are more consistent, and the title bar shows only states that need attention. The mobile access and connection settings sections have been renamed to describe remote access and remote connections.
- Fixed Node or agents sometimes not being found on Linux and macOS hosts over SSH that use nvm, fnm, or Volta.
- Fixed terminal approvals sometimes not showing a card, and a focus outline appearing when scrolling with the keyboard after clicking a scroll area.

The app code for this release comes from commit `e4851e7c`.
