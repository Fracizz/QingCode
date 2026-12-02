# T46 MCP 与插件管理

## 范围

- 桌面主聊在当前对话的 MCP 面板手动刷新、展开可见工具名称并查看状态。Codex 可以显示来源插件和工具发现失败，Claude 读取已运行会话的 SDK 状态。pi 按能力矩阵隐藏入口。
- 桌面 Codex 支持用户确认后重新加载目标机已有的 MCP 配置。仅在进程已运行且支持该操作时提供，由目标机校验活动轮次。重新加载会为该进程中已加载的对话安排刷新，部分失败时仍可能已应用部分变更。配置与认证由目标上的官方程序处理。
- 「设置 → 插件」共用目标机选择。用户主动读取 Codex 用户级插件清单时可查看安装状态、有效启用状态、版本与来源。读取可能触发 Codex 自己的远程插件同步，进入设置或切换目标时等待用户操作。Codex 尚未运行时可由用户主动打开。官方仍将 `plugin/list`、`plugin/install` 和 `plugin/uninstall` 标为开发中，安装与卸载由目标上的 `codex plugin add` 和 `codex plugin remove` 管理。
- 离线工具展示搜索实际使用的实现、目标机托管版和本机缓存的匹配包。替换时核对当前版本和待安装版本，完成后刷新目标状态。批量分发复用同一安装入口。本机、SSH 和纯直连权限按 [T42](T42-offline-tool-plugins.md) 执行。

## 验收

- Codex 与 Claude 在桌面主聊核对工具列表、空列表、未启动、需认证、读取失败与重试，并确认侧聊顶栏隐藏 MCP 入口。旧目标仅提供工具数时仍能展示。pi 确认按能力降级。
- 在 Codex 已运行时验证设置读取已安装插件。切换本机与 SSH 目标时核对列表归属；进程尚未运行或接口过旧时检查提示。
- 在高、矮窗口分别查看少量和多条插件。短清单随内容收缩，长清单可由鼠标和键盘滚动到底部，刷新按钮和管理说明位于清单滚动区外。继续向下可以查看离线工具的安装状态。工具管理只执行插件相关请求。
- 验证桌面本机与 SSH 的 Codex 重新加载、活动轮次保护与失败反馈。纯直连保持只读。
- 对照系统 rg、托管版本和离线包。验证版本替换确认、刷新后的实际使用状态、纯直连限制以及原有包校验。

官方依据见 [Codex 0.172.0 app-server 协议](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/common.rs)、[MCP 重新加载行为](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/README.md#mcp-configuration-reload)、[Codex app-server 方法状态](https://learn.chatgpt.com/docs/app-server)及 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript)。
