## 中文

**Android 与电脑版兼容性** 无强关联。本版改动集中在电脑版和目标服务，Android 可单独更新。

- 底栏新增资源面板：展开 CPU 与内存胶囊可查看目标机上各终端、对话 Agent 和 QingCode 自身的占用，并可结束终端。「设置 → 外观」可关闭资源占用或调整 3～10 秒的采样间隔，默认 5 秒。
- 底栏新增 Agent CLI 更新入口：按目标分组提示 Codex、Claude、pi 的新版本，确认后执行官方升级命令，支持全部更新。Linux 和 macOS 上用官方独立安装包装到 `/usr/local/bin` 等位置的 CLI 不再被误判为 npm 安装。
- Pi 模型菜单和「图片附件已禁用」提示新增刷新按钮。在目标机修改 pi 模型配置（如 `models.json`）后，点刷新会重启空闲的 pi 进程，重新读取模型及其图片能力，无需重开应用。
- Windows 目标支持一键安装 ccusage，不必再手动导入离线包。
- 已查看过的完成终端在重启或升级应用后不再重新显示完成标记。
- 终端对话视觉优化：底栏并入快捷键栏，工具栏分组，搜索结果高亮更清晰。

本版应用代码来自提交 `da42be27`。

## English

**Android desktop compatibility** No strong dependency. This release mainly changes the desktop app and the target service, so Android can be updated on its own.

- New resource panel in the status bar: expand the CPU and memory pill to see usage by each terminal, conversation agent, and QingCode itself on the target, and end terminals from there. In Settings → Appearance you can turn resource usage off or set the sampling interval from 3 to 10 seconds. The default is 5 seconds.
- New Agent CLI update entry in the status bar: it lists new Codex, Claude, and pi versions per target and runs the official upgrade command after you confirm, including Update all. On Linux and macOS, CLIs installed by the official standalone installer in places such as `/usr/local/bin` are no longer mistaken for npm installs.
- The Pi model menu and the "image attachments disabled" notice now have a refresh button. After you change the pi model config on the target (such as `models.json`), refreshing restarts idle pi processes and reloads the models and their image support without restarting the app.
- Windows targets can install ccusage with one click instead of importing an offline package.
- Finished terminals you have already viewed no longer show the finished badge again after the app restarts or updates.
- Terminal conversation visuals are refined: the status bar joins the shortcut bar, toolbar buttons are grouped, and search highlights are clearer.

The app code for this release comes from commit `da42be27`.
