# T68 真实 CLI 与假模型服务测试

测试工具和 Codex 暂停目标保护已实现。Claude 终端已在 Linux 完成隔离测试。Windows 尚未验收，Codex 终端的外连检查仍失败。

现有自动化测试主要用 `packages/server/test/fake-codex.mjs` 和假 SDK 代替 Agent，验证的是我们对协议的理解。真实 CLI 的启动提示、输入框就绪时机、排队和进程生命周期只能手工验收，还会消耗额度。

经真实 Hub 验证手机和桌面的消息送达、断线回放，或常驻供客户端联调，见[本地模拟测试平台](../simulation.md)。

## 范围

- 提供只监听回环地址的假模型服务，按脚本返回流式正文、工具调用、错误、限额和延迟，并记录收到的请求，用来核对消息是否送达、是否重复。
- 用本机已安装的 Codex、Claude 和 pi 运行，经 daemon 的正常入口驱动，覆盖结构化对话和终端模式。
- 每次运行使用独立的临时目录存放配置、会话和状态，结束后清理。记录 CLI 版本，结果按版本说明。
- 首批场景：
  1. Claude 安排唤醒后空闲，核对进程与唤醒是否保留（T62）。
  2. Codex 恢复目标已暂停的会话时，可能弹出「Resume paused goal?」并默认选中恢复。核对终端模式发送的回车是否误恢复目标、消息是否丢失。确认有问题时在本卡修复。
  3. pi 启动中、扩展加载中和等待重试时发送消息，核对恰好送达一次。
  4. 三种 Agent 的停止、排队、引导和断线重连。

## 约束

- 只用于测试。假服务地址和占位密钥仅传给测试启动的子进程，产品代码不得注入模型地址或凭据，见[适配规范 §3.2](../agent-adapters.md#32-认证归属)。
- 不读取、复制或修改用户的真实配置与凭据。临时目录未生效时立即失败，不回退到默认目录。
- 除假服务外不访问网络。CLI 仍有外部请求时记录下来，不当作通过。
- 默认不进入 `pnpm check`，用环境变量显式启用。未安装的 CLI 标为跳过并说明。不为此安装依赖或 CLI。

## 参考

alma `postmortem/499-a-message-pi-took-and-dropped.md` 与 `501-a-message-to-codex-restarted-a-stopped-goal.md` 的复现方法。

## 验收

1. 三种 CLI 各至少一个场景在 Windows 本机跑通，假服务收到的消息与发送内容一致。
2. 运行前后用户的真实配置目录没有变化。
3. 场景 2 有明确结论，写明 Codex 版本。
4. 连续运行 10 次结果一致，没有残留进程和临时目录。

## 2026-12-25 实现与验证

`packages/server/test/real-cli.mjs` 从源码打包测试 daemon，走正式 IPC 和 PTY。只使用独立目录与合成消息。假服务仅监听回环地址，按请求返回流式回复、工具调用、延时和错误。需在断网的临时环境显式启用，默认不进入 `pnpm check`。Linux 可以在仓库根运行以下命令，网络和进程隔离只作用于测试子进程。

```bash
QN_REAL_CLI=1 QN_REPEAT=10 unshare -Urnpf --mount-proc --kill-child sh -c 'ip link set lo up && exec node packages/server/test/real-cli.mjs'
QN_REAL_CLI=1 QN_SCENARIO=paused unshare -Urnpf --mount-proc --kill-child sh -c 'ip link set lo up && exec node packages/server/test/real-cli.mjs codex'
QN_REAL_CLI=1 QN_SCENARIO=terminal QN_REPEAT=10 unshare -Urnpf --mount-proc --kill-child sh -c 'ip link set lo up && exec node packages/server/test/real-cli.mjs claude'
```

- Linux 本机 Codex 0.180.0、Claude 2.1.358、pi 1.11.0 的结构化发送与重连回放各连续通过 10 次。分别运行 `stop`、`steer` 和 `queue`，核对中断、引导及上一轮结束后的下一次请求。排队用例模拟客户端在空闲时提交，客户端的真实队列另有 Vitest 覆盖。隔离重跑后无遗留测试目录和进程。
- `wake claude` 使用实际的 ScheduleWakeup，query 和 daemon 的空闲阈值为 3 秒和 3.5 秒，设置 60 秒后唤醒。断开客户端后收到唤醒请求，重连回放两轮完成事件。未等实际 40 分钟。`extension pi`、`retry pi` 和 `terminal pi` 通过。另用 `retry-steer pi` 在 429 等待期发送第二条引导，假服务只收到一次该消息。
- Codex 0.180.0 恢复暂停目标时出现默认选中 Resume goal 的菜单。修复前快捷键把正文和回车分两次提交，CLI 吞掉正文并恢复旧目标。电脑与手机现在共用发送队列，正文获目标确认后才延迟 250 毫秒发回车。两帧都在 `term.write` 标记 `shortcut: true`，菜单在两帧之间弹出也会阻止自动回车。普通输入标记为 `false`，允许用方向键与回车、Esc 或数字选择。旧客户端缺少标记，菜单拒绝正文和紧随的回车，数字键可能来自快捷键，需用方向键和回车选择。
- `paused codex` 在 10 次独立隔离运行中均拒绝合并提交、新版和旧版快捷键的分帧提交，假服务均无新增请求。另测向下再回车和按数字 2，选择 Leave paused 后重新发送的新提问各送达一次。Codex 0.180.0 [启动时预取公告](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/lib.rs#L1249)，[请求地址](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/tooltips.rs#L235-L242) 指向 raw.githubusercontent.com。关闭更新检查后仍有尝试，回环代理已拒绝，`paused` 与 `terminal` 两项的外连断言仍失败。
- `terminal claude` 在临时配置目录预置空测试项目的引导状态，使用回环服务的占位值，禁用插件市场自动安装及[后台标题生成](https://code.claude.com/docs/en/env-vars#claude-code-disable-terminal-title)。同时识别版本和输入框上下分隔线，避免把选择菜单当作输入框。Claude Code 2.1.358 在 Linux 连续 10 次各收到一次提问，未记录外连。
- 尚未完成 Windows 隔离环境与三种 CLI 的交叉验收。测试机的真实配置和账号不能用作夹具，不在正常工作机上更改网卡配置。

## Claude steering during a long command

Run `QN_REAL_CLI=1 QN_SCENARIO=steer-tool node packages/server/test/real-cli.mjs claude` in the same isolated environment. The fixture starts a 20-second command, steers one second later, and checks that the steer reaches the model within 12 seconds and that the command is listed as a background task.

## Codex thread recovery

In an isolated loopback-only environment, run `QN_REAL_CLI=1 QN_SCENARIO=recover node packages/server/test/real-cli.mjs codex`. The fixture delays the first response, interrupts that specific turn, and checks that recovery sends no user input. It then submits one retry, changes the model and verifies that the same thread retains history.

QingCode sets `thread_unload_delay_secs = 0` on its persistent thread opens. After the last subscription ends, Codex can release the writer immediately. This can discard transient MCP state when its last connection closes. Reconnection waits for `thread/closed` or an explicit `notLoaded` result, then uses `thread/resume` with the original ID. A branch retry only interrupts the source and opens a new persistent fork. The mock model cannot establish the cause of latency on a live provider.
