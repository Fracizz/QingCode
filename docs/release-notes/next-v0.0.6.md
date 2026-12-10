## 中文

**Android 与电脑版兼容性** 有强关联。手机上的终端与终端对话需要电脑版 `0.0.6` 或更高版本。连接 `0.0.5` 等旧版电脑时，普通对话、文件和设置仍可使用，但终端入口不可用。请先升级配对的电脑，再更新 Android。

- 新增 Agent 终端对话模式：Codex、Claude 和 pi 可在终端里运行官方 CLI，并可按目标机选择哪些 Agent 新建对话时走终端。侧栏列出终端中的会话，显示运行、待处理和有新结果状态，点击即可转到对应终端。新建时显示启动动效和侧栏占位行。
- 终端支持分屏、快捷键栏与快捷键管理、粘贴图片和附件、GPU 加速渲染，以及「添加到对话」填入 CLI 输入框。Claude 终端可跨项目预热，空闲的 Agent 终端会自动休眠。
- 手机可打开、接管、上传图片到和批量关闭终端，终端标题与滚动条与电脑一致。
- 底栏新增资源面板，可查看目标机上各终端、对话 Agent 和 QingCode 自身的 CPU 与内存占用并结束终端；新增 Agent CLI 更新入口，按目标提示 Codex、Claude、pi 新版本并执行官方升级命令。
- Pi 模型配置修改后可在模型菜单手动刷新。Windows 目标支持一键安装 ccusage。
- 侧栏「工作区」搜索点选项目后，项目列表会定位并把该项目保持在中间。Windows 应用更新显示进度，终端可按 Ctrl 点击路径跳转并复制可见输出。
- 多台不同版本的电脑连接同一目标时，目标机服务只升不降，避免反复重连。修复 iOS 手机网页版登录被来源校验拒绝的问题，改进 Windows ConPTY 与终端输入响应。

本版应用代码来自提交 `8127387e`。

## English

**Android desktop compatibility** Strong dependency. Terminals and terminal conversations on mobile require desktop `0.0.6` or later. With older desktops such as `0.0.5`, chats, files, and settings keep working, but terminal entry points are unavailable. Update the paired desktop before updating Android.

- New agent terminal conversation mode: Codex, Claude, and pi can run their official CLIs in a terminal, and you can choose per target which agents open new conversations in a terminal. The sidebar lists terminal sessions with running, pending, and new result states, and selecting one opens its terminal. New terminal conversations show a launch animation and a placeholder row in the sidebar.
- Terminals support split panes, a shortcut bar with shortcut management, pasting images and attachments, GPU-accelerated rendering, and Add to Chat into the CLI input. Claude terminals can be prewarmed across projects, and idle agent terminals hibernate automatically.
- Mobile can open, take over, upload images to, and close several terminals at once. Terminal titles and scrollbars match desktop.
- New resource panel in the status bar shows CPU and memory usage by each terminal, conversation agent, and QingCode itself on the target, and can end terminals. A new Agent CLI update entry lists new Codex, Claude, and pi versions per target and runs the official upgrade command.
- After changing the pi model config, refresh it from the model menu. Windows targets can install ccusage with one click.
- Selecting a project from the sidebar workspace search now scrolls the project list to it and keeps it centered. Windows app updates show progress, and terminals support Ctrl-clicking paths and copying visible output.
- When desktops with different versions connect to the same target, the target service only upgrades and never downgrades, which avoids repeated reconnects. Fixes iOS mobile web sign-in being rejected by the origin check and improves Windows ConPTY and terminal input responsiveness.

The app code for this release comes from commit `8127387e`.
