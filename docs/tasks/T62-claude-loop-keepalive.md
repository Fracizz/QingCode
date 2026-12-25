# T62 保留等待唤醒的 Claude 对话

状态：已实现，Linux 本机缩短空闲时限验证通过。待 Windows 本机、Linux SSH 和真实 40 分钟断线验收。

修复前，Claude SDK 对话空闲 30 分钟后，`touch` 关闭 query 并结束 CLI 进程（`packages/server/src/claude/bridge.ts`）。关闭前只检查当前轮次、准备与回滚状态、MCP 变更和后台任务，没有检查 `ScheduleWakeup` 与 `CronCreate`。这两类安排只存在于 CLI 进程内，下一次唤醒间隔超过 30 分钟时会随进程丢失。daemon 的空闲退出和升级判断（`daemon.ts` 的 `hasOtherWork`）也没有计入。

复现结果和当前限制见文末。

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

## 实现和验证记录（2026-12-25）

- `claude/wakeups.ts` 只接收当前 SDK 进程主会话的结构化工具调用及成功结果。使用 `scheduledFor` 和 `nextFireAt`，后续时间按目标机的本地 cron 表达式和首次偏移估算。忽略已持久化的任务、历史回显和子代理。单次计划过期宽限 10 分钟，重复计划按 CLI 的较短上限或 7 天释放。到期只移除 QingCode 的保活，不向模型发送消息。
- `UserPromptSubmit` 带唤醒来源时立即更新。实测 Claude CLI 2.1.358 有时不提供来源，`Stop.session_crons` 仍提供完整清单，可在该轮结束时校准。该版本 `CronCreate` 返回的 `maxAgeMs` 为 2,592,000,000（30 天），QingCode 的 7 天是本卡约定的保活上限。终端和终端聊天也用 Stop 的清单阻止休眠和自动升级，旧 CLI 缺少此字段时无法确认。Codex 仅按当前进程的目标事件保护 active 目标，清除、暂停、关闭或进程退出后释放。pi 保持原有行为。
- 桌面主聊、侧聊和手机复用后台任务状态和停止确认。快照、通知和列表带可选 `wakeup` 摘要，包含等待数、预计时间与本批计划标识。旧端忽略。SDK 没有单独删除 cron 的控制接口，用户确认停止时仅在无其他工作时关闭这个会话的 query，结束其全部进程内计划。任务有变、轮次或其他后台工作尚未结束时拒绝操作。强制更新 Server 或强制重启 Claude 前提示会丢失循环。

### 验证

- Linux 本机，Claude CLI 2.1.358，Agent SDK 0.3.332。首次普通 SDK 请求未在 60 秒内完成。后续使用独立临时主目录、配置目录和 daemon 状态目录，通过只监听回环的临时假模型服务返回工具调用，真实 CLI 负责执行。将 query 和 daemon 空闲阈值缩为 3 秒和 3.5 秒，安排 `ScheduleWakeup` 60 秒后执行并断开所有客户端。旧版 bridge（`eacea51d`）在断开 5.3 秒后已退出。新版在第 93 秒收到唤醒后的模型请求，第 94 秒重连回放两次 `turn/completed`，待唤醒清单为空。再次断开，第 99 秒 daemon 已正常退出，退出码 0。CLI 的预计时间与实际触发时间可能有偏差。
- `pnpm exec vitest run packages/server/src/claude/{bridge,sdkDaemon,wakeups}.test.ts packages/server/src/terminal/{manager.status,claudeHookStatus}.test.ts packages/server/src/codexHost.test.ts packages/codex-client/src/agentControls.test.ts apps/desktop/src/renderer/src/features/settings/AgentSection.test.tsx apps/desktop/src/renderer/src/components/shell/TargetSwitcher.test.tsx` 通过 309 项。假时钟验证等待 40 分钟、宽限 10 分钟、再空闲 30 分钟后关闭。
- `pnpm exec vitest run packages/server/src/e2e.test.ts packages/codex-client/src/i18n/{coverage,node}.test.ts` 通过 57 项，跳过 1 项。可续接终端的自动升级用例显式开启休眠，避免与默认关闭休眠的现行行为冲突。
- 未跑实际 40 分钟等待、Windows 本机、Linux SSH 或手机真机。真实 CLI 的短时实验使用了临时验证脚本，通用的可重复测试设施见 [T68](T68-real-cli-fake-model-tests.md)。
