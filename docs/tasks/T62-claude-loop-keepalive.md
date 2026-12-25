# T62 保留等待唤醒的 Claude 对话

状态：待实现。优先级最高，属于可靠性缺陷。

Claude SDK 对话空闲 30 分钟后，`touch` 关闭 query 并结束 CLI 进程（`packages/server/src/claude/bridge.ts`）。关闭前只检查当前轮次、准备与回滚状态、MCP 变更和后台任务，没有检查 `ScheduleWakeup` 与 `CronCreate`。这两类安排只存在于 CLI 进程内，下一次唤醒间隔超过 30 分钟时会随进程丢失。daemon 的空闲退出和升级判断（`daemon.ts` 的 `hasOtherWork`）也没有计入。

以上由读代码得出。动手前先用真实 Claude 复现，并记录 CLI 版本。

## 范围

- 从 SDK 消息流识别主 Agent 的 `ScheduleWakeup`、`CronCreate`、`CronDelete` 调用及结果，为每个对话维护等待中的唤醒。只登记执行成功的调用，不解析界面文字。
- 有等待中的唤醒时，不因空闲关闭 query，daemon 不空闲退出，自动升级推迟。用户确认的强制更新和强制重启照常执行，并提示会丢失的循环。
- 唤醒按时效失效：单次唤醒超过预定时间 10 分钟仍未触发即移除，重复任务最长保留 7 天。进程退出、用户中断或删除任务后同步清除。实现时按所用 CLI 版本核对这些时限。
- 两端在对话运行状态处显示「等待下次唤醒」和预计时间。停止沿用现有入口，不新增自动续跑。
- Claude 终端和终端聊天不受 SDK 空闲计时影响，需核对升级时的终端回收（`terminalManager().blocksUpgrade`）是否会中断循环。
- Codex 目标与 pi 不使用这两个工具。核对 Codex `thread/goal/*` 处于 active 时，daemon 空闲退出是否会中断目标。

纯逻辑放 `packages/server/src/claude/` 下的独立模块并配单测。协议新增字段时，旧客户端忽略，旧目标不显示状态。

## 参考

alma `electron/herdr/keep-going.ts`。它通过解析会话文件判断，本项目优先使用已有的 SDK 消息流，恢复历史对话时不凭旧记录推断进程内仍有唤醒。

## 验收

1. 用假 SDK 覆盖创建、删除、单次触发、重复触发、过期、工具失败、用户中断和进程退出，核对空闲计时与 daemon 判断。
2. 真实 Claude SDK 对话安排 40 分钟后的唤醒，断开全部客户端，到点后能继续，重连后内容完整。
3. 唤醒结束或取消后恢复 30 分钟空闲回收，没有残留进程。
4. 有等待中的唤醒时自动升级会推迟，强制更新前显示提示。
5. Windows 本机和 Linux SSH 各验收一次，核对桌面主聊与手机的状态。
