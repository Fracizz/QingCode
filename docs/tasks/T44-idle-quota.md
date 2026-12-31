# T44 额度读取与节流

Codex 仅在界面可见且目标有运行中的轮次、后台任务，或距上述活动结束不足 15 分钟时自动读取。连接、切换目标、查看历史和回放旧事件不产生新活动。自动查询按客户端和目标节流，默认间隔 30 分钟，可选 5 分钟至 6 小时的档位。定时检查、回到前台和活动事件共用该间隔，按距上次额度请求的时间计算。桌面和手机分别保存设置，额度推送随到随更新。手动刷新可在空闲时发起，距上次额度请求至少 5 分钟。账号总用量单独按 2 分钟节流。兑换重置卡后、确认已重置的额度时可即时读取。

Claude 的桌面主聊、侧聊、Android 和手机网页共用目标机读数。自动读取只取缓存。详情缺少有效的五小时或每周窗口且未处于限额状态时可补查，手动刷新也可补查。同一目标机、同一 Claude 配置目录的 SDK `/usage` 查询至少间隔 15 分钟，同一时刻最多一次。详情与手动刷新共用此限制。成功后由目标机推送，旧 CLI 缺少结构化结果时继续用现有来源。采集条件见 [Agent 适配规范 §4](../agent-adapters.md#4-用量限额与并发)。

最大化 Agent 终端时，桌面标题栏随当前终端标签选择目标和 Agent。Claude 缺少结构化窗口时，桌面可从当前提示符下方的状态栏读取明确标出的 `5h:` 和 `7d:` 已用百分比，换算成剩余比例。屏幕读数仅用于当前标题栏和其详情，不推断重置时间、不写入账号缓存，也不影响手机的主机额度。实机核对 Claude 终端的 `5h:12% · 7d:73%` 显示为「5h 剩 88% · 周 剩 27%」。切到另一 Agent 标签或收起面板时，旧终端读数应立即撤下。

桌面与手机按同一优先级合并客户端在途查询。同一连接和目标已有读取时，同级或较低优先级的调用共享这次请求。较高优先级的调用等待读取结束，再按当前额度和节流规则决定是否补查。

新客户端遇到不支持新读取方法的旧 daemon 或旧手机网关时，自动读取沿用缓存和推送，详情缺少有效窗口且未处于限额状态时回退到原读取方法。新 daemon 保留旧客户端的原读取方法。pi 每个会话的 `get_session_stats` 至少间隔 2 分钟，短时间内的请求合并为一次最新统计。本轮用量仍随事件更新。

验收覆盖三个 Agent 的能力边界、桌面主聊和侧聊、Android 和手机网页、活动与空闲、窗口重置、跨客户端去重、旧 daemon/网关降级和旧 Claude CLI。

Desktop Settings → Account and quota uses the same host and Agent selection for subscription quota and ccusage history. Check that remaining percentages and reset times appear above the report, that Refresh quota works independently of Refresh report, and that switching host or Agent shows only its own data. Codex and Claude can display the last saved reading offline. Pi shows quota for an open bridge with an OpenCode Go model.

用仅含每周窗口的 Claude `/usage` 报告验证五小时读数不会丢失。待五小时重置后，详情仍显示每周额度，并在五小时行提示暂无数据。结构化报告按窗口名识别 `session`、`weekly_all`，兼容 `five_hour`、`seven_day`。`/usage` 或 SDK 已明确上报使用率但未提供重置时间时，按读数时间最多显示 15 分钟，已知的重置时间更早时按该时间失效。

核对桌面「设置 → 通用」和手机「应用设置 → 对话」的默认档位、上下限及重开后的设置。连续活动时，用定时检查、活动事件和前台切换触发自动刷新，确认共用一次查询。活动结束满 15 分钟后继续显示最后一次读数。验证手机连接唤醒仍按原节奏运行。

pi 的 OpenCode Go 额度仅在打开用量详情和手动刷新时读取。核对桌面主聊、侧聊和手机按当前模型选择提供方，重复打开时合并同一目标机同一提供方的在途请求。验证 5 小时、每周、每月已用与剩余比例、重置时间、认证失败、缺少窗口及切换到其他提供方后撤下旧读数。不得显示密钥或原始响应。详见[适配规范 §4](../agent-adapters.md#4-用量限额与并发)。

## Account acceptance

- Open desktop settings, main and side chat details, mobile Web and Android usage details. Check the selected target and Agent. For pi, verify the selected provider or enter a provider ID when no model supplies one.
- Use synthetic accounts to verify that email starts masked, toggles on click or tap and returns to masked on a scope change. Omit unavailable fields. An unknown status must not count as a logout.
- Open both account actions. Verify that no login, logout or credential input is sent automatically. Close the temporary terminal and recheck the official status. Verify fallback instructions on an older target or when mobile has no suitable project.
- Confirm that sign-out clears saved quota and ignores late results. When Codex reports a different running account, ignore that process's quota until the accounts match or the user confirms an idle restart. Keep historical ccusage reports independent.
