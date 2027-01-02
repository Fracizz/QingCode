/** `qn guide` 的说明，随 server 版本发布，保证与命令一致。 */
// i18n-ignore: qn 命令输出给终端里的 Agent 读取，不随界面语言切换
export const AGENT_GUIDE = `# qn — 在 QingCode 中调度软件能力

\`qn\` 由 QingCode 注入到它拉起的 Agent 与终端中（PATH 里找不到时用 \`$QN_CLI\` / \`%QN_CLI%\`）。
所有命令都可加 \`--json\` 输出机器可读结果；失败时退出码非 0，错误写到 stderr。

## 边界
qn 只做查询和对用户可见的界面动作，不能执行命令或写文件；需要运行命令请用你自己的 shell 工具。
用户在对话中允许后，还可以发起其他对话。

## 提醒用户
    qn notify "构建完成，3 个测试失败" [--title 标题]
提醒已连接的电脑和手机。手机断线期间的提醒不会补发。
--json 中 delivered 统计界面连接数，forwarded 单独统计转发的节点网关数，无法确认网关后的手机是否收到提醒。
适合长任务结束、需要用户决策时使用，请勿频繁打扰。

## 在用户编辑器中打开文件
    qn open <路径> [--line N] [--column N]
路径可为相对当前目录。

## 运行配置（用户在 QingCode 里启动的程序，如 dev server）
    qn run list
    qn run output <runId> [--since SEQ] [--tail 行数]
只读：可查看日志排查问题，不能启动或停止。

## 终端（用户在 QingCode 里打开的终端）
    qn term list
    qn term read <termId> [--tail 行数]
只读：读取屏幕输出（已去除 ANSI 控制符）。

## 发起其他对话（需要用户在当前对话中允许）
    qn chat start --grant <授权码> --agent codex|claude "任务说明"
    qn chat read <id> --grant <授权码> [--wait 秒数]
    qn chat list --grant <授权码>
授权码随用户消息提供，没有时不可用。新对话看不到当前对话的内容，修改文件前会请用户批准，并消耗用户的额度。

## 状态
    qn status
`
