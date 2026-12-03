# T50 通过远程对话管理电脑项目

## 范围

- 用户在电脑版的 SSH 连接编辑表单勾选「允许此连接中的 AI 管理项目列表」。默认关闭。可填写一个目标机上的绝对目录作为新项目的自动信任范围。
- 参考 Orca，连接授权后，QingCode 在 Agent 启动时通过 SSH 安装简短的 `qingcode-cli/SKILL.md`。Codex 用用户级 `~/.agents/skills`，Claude 用 `~/.claude/skills`，pi 用 `~/.pi/agent/skills` 或 `PI_CODING_AGENT_DIR` 下的 `skills`。目标路径已有不同内容的 `SKILL.md` 时，先在同目录备份到 `SKILL.md.<UUID>.bak`，再原子替换。内容相同时直接复用，重新连接会补装缺失文件。
- 桌面主聊、侧聊和已配对手机通过该连接发送普通文本或引导消息时，会传入本会话对应电脑的 CLI 前缀。Agent 按需在前缀后追加 `skill` 读取当前版本的帮助。关闭授权后项目请求立即失效，已安装的 Skill 文件保留。pi 临时侧聊沿用无工具模式。用户可以说「把当前目录加到 QingCode 项目列表」或「从 QingCode 移除这个项目记录」。
- 目标机上的 `qn-server.cjs projects` 提供 `skill`、`list`、`add` 和 `remove`。CLI 调用目标机的已鉴权本地 IPC。远端 daemon 通过已建立的连接把结构化操作发回发起这轮对话的电脑。电脑重新读取该 SSH 连接的授权，只操作该连接下的项目记录。SSH 连接的 TLS 加速使用同一套项目工具，单独导入的 TLS 直连目标没有项目工具入口。
- 添加时由目标服务检查目录存在并解析真实路径。只有原路径和真实路径都在已配置的信任范围内，新项目才默认信任。已有项目沿用保存的信任决定。移除使用项目 ID，沿用现有项目移除、暂停定时任务和撤销信任的逻辑，保留目录和文件。
- 电脑版收到变更后刷新。手机通过原来的配对网关读取同一列表，下拉刷新即可。

## 验收

- 在 Windows 电脑连接 Linux SSH 目标后，用三种 Agent 在主聊和支持工具的侧聊添加现有目录。手机向同一配对电脑发起项目指令，刷新项目列表确认主机、路径及信任状态。
- 对同一目录重复添加、移除已登记项目和跨连接的项目 ID。验证重复添加沿用项目 ID 和信任决定，移除前暂停项目定时任务，远端文件保留。
- 验证未授权连接、关闭授权、断线、旧 daemon、单独 TLS 直连和两台电脑连接同一目标的处理。验证信任范围内、范围外、前缀相似的目录及符号链接跨范围的结果。

公开 Skill 入口见 [Codex 用户级目录](https://developers.openai.com/api/reference/cli#use-the-cli-from-a-coding-agent)、[Claude Code Skills](https://code.claude.com/docs/en/skills) 和 [pi Skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)。
