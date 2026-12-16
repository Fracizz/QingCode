# T47 工作区、待处理与 Agent 操作

在 T40 的对话能力上补齐桌面和手机的待处理入口、独立工作区、差异评审和 Agent 预设。协议保持向后兼容。Agent 原生能力以目标实际版本及公开接口为准。

| 范围 | 实现与验收 |
|---|---|
| 待处理 | 工作区聚合已连接目标的待审批、待回答和未读失败。收到请求解决或异步答案的回显后两端同步。重连拉取状态，轮次结束后仍可回答异步问题。Codex 回退已追踪的会话后按公开历史校正异步提问。旧目标沿用会话行状态。 |
| 桌面项目排序 | 点击未高亮的时钟进入最近更新，按项目最新对话的更新时间排列。验证后台更新时项目保持原位，仅在重排会改变顺序时显示提示点。点击带点的时钟重排，点击高亮且无点的时钟恢复手动顺序。验证悬停和键盘聚焦提示、筛选菜单同步及会话状态角标。 |
| 手机项目排序 | 排序胶囊紧接在工作台左侧「全部对话」后面，大小和对齐见 [T39](T39-mobile-workspace.md)。验证单次点按即可进入最近更新、应用待重排顺序或恢复手动排列。 |
| 独立工作区 | 在电脑的已信任 Git 项目选择基准创建 worktree 并新建对话。服务在目标机为每个 worktree 建独立分支。文件、终端、Git 和对话使用登记后的独立路径。手机以普通项目打开。清理前确认，保护未保存、未跟踪及忽略文件，保留分支。 |
| 差异评审 | 桌面在差异文本中拖选内容，右键添加批注并加入当前会话草稿。验证部分行、跨行和连续添加。手机在聊天文件改动中点按行号批注。已有草稿和发送方式保留，换目标或会话时确认归属。 |
| 命名预设 | 在电脑配置名称、Agent、模型、推理强度和受支持的访问模式。两端可选用于新对话，约束沿用原有权限确认。 |
| Codex | `/goal` 管理目标、预算和状态，`/review` 评审工作区改动、基准分支、指定提交或自定义范围。走 app-server 稳定接口。 |
| Claude | 提问选项使用 SDK 的 Markdown 预览。桌面查看 MCP 服务状态，在空闲会话重连和启停单个 MCP。后台任务显示父子关系和进度。 |
| pi | 通过公开 RPC 展示扩展通知、MCP 告警和原生重试。复用会话统计显示累计用量。手动压缩可指定保留重点。 |
| 提示词建议与 Agent 能力说明 | 桌面 Agent 设置显示能力说明。核对 pi 的扩展安装命令、启动参数及官方命令确认示例入口。Codex 0.172.0 起可按目标开启官方实验采样，验证只在成功用户轮次生成、跨端填入、过期取消和旧版降级。 |

待处理文件只写会话、问题标识和时间。审批保留运行期间的生命周期。worktree 沿用 Git 和 Agent 本身的权限，配置、忽略文件及未提交改动留在原工作目录。pi 的扩展能力随用户自行安装的扩展而定。

pi 的公开 RPC 只传通用工具名和结果。待办和子代理的专用界面可在兼容扩展提供可校验来源后单独适配。

自动化验收运行 `pnpm check`、`pnpm build`、`node apps/mobile/web/build-both.mjs`。Windows 本机、Linux SSH 和已配对手机的实机联动检查作答同步、worktree 路径、差异回传和三种 Agent 的原生入口。认证状态检查覆盖已登录、需要认证、旧版 CLI 和 pi 提供方选择，确认查询不开会话也不发送消息。

参考 [Paseo Worktrees](https://paseo.sh/docs/worktrees)、[Paseo 评审反馈](https://github.com/getpaseo/paseo/pull/6455)、[Paseo Agent Profiles](https://paseo.sh/docs/agent-profiles)、[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) 和 [pi RPC](https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/docs/rpc-commands.md)。
