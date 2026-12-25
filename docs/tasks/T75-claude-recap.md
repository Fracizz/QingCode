# T75 显示 Claude 自带的进度回顾

状态：已实现，待新旧客户端实机互通验收。

用户离开一段时间后，Claude CLI 会在会话记录中写一段回顾（`type: system`、`subtype: away_summary`），说明做到哪一步、接下来做什么。终端聊天目前不显示这类记录。本机 1548 个会话中约 307 个有回顾，共 523 条，绝大多数紧跟在一轮结束的记录之后。

## 范围

- Claude 终端聊天按原位置显示「回顾：……」，电脑和手机相同。去掉末尾只适用于终端的 `/config` 提示。
- 只读取 CLI 已写入的记录，不触发生成，不额外消耗额度。用户在 CLI 的 `/config` 中关闭后不再出现。
- 回顾不影响本轮耗时、送达核对、中断判断和本轮结果汇总。
- SDK 对话、Codex 和 pi 不提供。官方 SDK 的历史接口即使开启 `includeSystemMessages`，也只返回部分回顾的标识，不含正文（抽查 12 个会话）。其他 Agent 没有对应能力。不调用模型补写。

## 实现要点

- 目标机在 `packages/server/src/claude/terminalTranscript.ts` 解析，协议增加一种记录类型，由 `packages/codex-client/src/terminalTranscript.ts` 转成提示条目，两端共用。
- `terminalChat.ts` 有多处按最后一条记录判断中断、撤回和实时回复，须略过回顾。`terminalDelivery.ts` 判断本轮是否以 API 错误结束时同样略过。
- 回顾之后自动续跑的内容不沿用原提问时间。
- 完成后更新[能力矩阵](../agent-capabilities.md)和[双端能力对齐](../client-capabilities.md)，补齐英文文案。

## 参考

alma `electron/herdr/recap.ts`。它为其他 Agent 另调模型生成回顾，不采用。

## 验收

1. 离开后 CLI 写入回顾，终端聊天在最后一条回复之后显示，重新打开和翻页后位置不变。
2. 有回顾的对话继续发送、停止、编辑重发和回退，行为与没有回顾时一致。
3. 电脑和手机各验收一次，旧版手机连接新版目标时不报错。

## 2026-12-25 实现与验证

只读取 Claude 主会话的 system/away_summary 原文，按顺序转成双端共用提示。已核对 Windows 会话的 content 字段和 CLI 固定尾注。回顾不影响 API 失败、中断和回填判断，自动续跑不沿用旧轮次计时。五个终端相关测试文件首轮复验 368 项通过、1 项按平台跳过。未触发模型生成回顾。
