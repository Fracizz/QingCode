# Claude 终端聊天与 Agent SDK 额度跟踪

**2026-12-23 · 持续跟踪**　[上游问题 #97074](https://github.com/anthropics/claude-code/issues/97074) 仍处于开放状态，Anthropic 未公开答复。实测中，SDK 默认标签 `sdk-ts` 消耗 5 小时额度的速度约为交互式 CLI 的 2 倍，改用 `qingcode` 标签后基本持平。QingCode 据此为 SDK 进程标明 `qingcode`，并将 Claude 的默认模式改为 SDK，仍可按主机选用终端或终端聊天。

## 两种模式如何工作

**终端聊天**为目标机上的官方交互式 `claude` 提供聊天视图。QingCode 根据会话记录、官方 Hook 和终端输出显示消息、提问和审批，把你的输入送回同一个终端。切换到原始终端界面（TUI）时，CLI 进程和对话都保持不变。对话由 CLI 驱动，查询模型和历史等操作仍可使用只读 SDK 接口。

**Agent SDK** 通过官方 SDK 的 `query()` 驱动结构化对话，是未保存选择时的默认模式。在电脑端「设置 → 智能体 → Claude 对话模式」可按目标主机切换。手机沿用电脑的选择，已打开的终端继续运行。详见[对话模式与接入边界](agent-adapters.md#21-claude-对话模式)。

两种模式都由用户在官方程序中完成认证并决定审批。QingCode 不代办登录、不读取或保存 Claude 凭据，也不伪造客户端身份。不同场景的认证要求见 [Anthropic 的认证和凭据使用说明](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)。

## 实测结果

2026-12-23 在 Windows 本机用同一 Max 订阅对照三种入口：Claude Code 2.1.357，Agent SDK 0.3.332，模型 `claude-opus-5-6`，推理强度 low。

| 入口 | 两轮 5 小时额度消耗 | 加权 token | 每百万加权 token | 相对 CLI |
| --- | --- | --- | --- | --- |
| 交互式 CLI，标签 `cli` | 1.1% + 1.1% | 2.306M | 0.95% | 1.00 |
| SDK 默认标签 `sdk-ts` | 2.2% + 2.2% | 2.296M | 1.92% | **2.01** |
| SDK，标签 `qingcode` | 1.1% + 1.0% | 2.304M | 0.91% | 0.96 |

- **方法**：每组并行 6 个会话，每个会话读取约 9.5 万 token 的唯一内容后回复一个词。三种入口先正序再倒序各跑一轮，共 36 个会话。CLI 经 QingCode 的 Windows ConPTY 后端运行。
- **计量**：用 SDK 的实验接口读取精确到 0.1% 的 `utilization_precise`，每组结束至少等 60 秒，连续两次读数一致后记录。
- **加权方式**：输入 1、5 分钟缓存写入 1.25、1 小时缓存写入 2、缓存读取 0.1、输出 5。
- **误差**：按读数精度估算，2 倍的误差约为 ±0.15。`qingcode` 与 `cli` 的差别在误差内。
- **范围**：只测了一个账号、一个模型和以缓存写入为主的负载。每周额度分别变化 0.2%、0.4% 和 0.3%，数值太小，不能得出结论。

两组 SDK 测试只有 `CLAUDE_CODE_ENTRYPOINT` 不同，token 量几乎相同，说明差异与入口标签有关。[T3 Code](https://github.com/pingdotgg/t3code/pull/28410) 也使用自己的标签，合并后的用户复测结果相近。

这是如实标明客户端名称，不冒充官方入口。Anthropic 没有说明第三方标签的计量规则，也没有明确认可这种做法，计量方式随时可能变化。

## 公开测试测到了什么

[Anthropic 帮助中心](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)说明，使用 Claude 订阅登录时，Agent SDK 和非交互命令 `claude -p` 仍占用订阅额度。使用 API 密钥时适用另一套计费规则。该说明没有公布不同入口之间的固定倍率。

除注明每周额度的一行外，下表比较的是**单位用量占去的 5 小时订阅额度**。各组测试对 token 的加权方式和参照入口不同，不能把结果合并成一个通用范围。

| 日期及来源 | 测试入口与参照 | 社区观察 |
| --- | --- | --- |
| 2026-09-25 [Claude Code #97074](https://github.com/anthropics/claude-code/issues/97074) | Max 订阅下的 `claude -p` 与交互式 CLI | 前者约为后者的 **1.8 倍**。这里测试的是非交互命令。 |
| 2026-10-17 [独立测试报告](https://github.com/kler/claude-usage-ab/blob/main/results/2026-10-17T09-41-03Z-run.md) | TypeScript SDK 默认入口与测试程序模拟的 VS Code 入口 | 按加权 token 计算约 **2.97 倍**。对照组没有运行真实 VS Code 扩展，也没有测试交互式 CLI。 |
| 2026-10-25 [T3 Code #24649](https://github.com/pingdotgg/t3code/issues/24649) | 当时的 T3 Code SDK 集成与交互式 CLI | 按每百万缓存写入 token 计算约 **1.6 至 1.7 倍**。11 月的新版测试已有人报告差距缩小到测量误差内。 |
| 2026-12-14 [#97074 中的复测](https://github.com/anthropics/claude-code/issues/97074) | Claude Code 2.1.346，Max 订阅，Opus 5.5，`claude -p` 与交互式 CLI | 两种 token 权重下分别为 **1.47 倍**和 **1.62 倍**。 |
| 2026-12-14 [#97074 中的每周额度测试](https://github.com/anthropics/claude-code/issues/97074#issuecomment-7710555437) | Claude Code 2.1.335，Max 订阅，Haiku 5.5，SDK 默认标签与交互式 CLI | 比较的是**每周额度**，约 **1.75 倍**，90% 区间为 1.1 至 2.8。 |
| 2026-12-21 [#97074 中的日志统计](https://github.com/anthropics/claude-code/issues/97074#issuecomment-7924278986) | Claude Code 2.1.351 至 2.1.353，Pro 订阅，Opus 5.5，`claude -p` 与 Claude Desktop | 5 小时额度约 **2 倍**，每周额度基本一致。非对照实验。 |

这些结果不能用于推算 token 数、API 费用或每周额度，也不能据此承诺 QingCode 能节省多少额度。

## 何时重新评估默认模式

升级 Agent SDK、调整对话入口或收到上游更新时，核对上述问题、[Claude Code 发布记录](https://github.com/anthropics/claude-code/releases)和官方额度说明。在本页补记日期、版本、来源及结论，区分单个应用的变化和通用计量规则的变化。

如需实测，在用户同意消耗额度后，用同一订阅、模型、推理强度和任务，交替运行 QingCode 终端聊天和 SDK。排除其他会话、预热和窗口重置的影响，记录 CLI 与 SDK 版本、输入输出和缓存 token、5 小时与每周额度各自的变化。重复对照，保留读数精度和误差说明。

如果官方要求第三方使用其他标签，按要求调整。如果复测显示 `qingcode` 标签的消耗明显高于 CLI，重新评估默认模式。调整默认值时保留用户已选的模式。
