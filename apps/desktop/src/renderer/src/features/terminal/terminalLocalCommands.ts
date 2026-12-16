import { t } from '@qn/codex-client'

/** 终端聊天里由 QingCode 执行的命令，与主聊同名命令行为一致；与 CLI 内置命令重名时以这里为准。 */
export const terminalLocalCommands = [
  { name: 'new', description: t('开始新对话') },
  { name: 'fork', description: t('从当前对话创建分支') },
  { name: 'copy', description: t('复制最近一条回复') },
  { name: 'diff', description: t('查看项目的 Git 差异') },
] as const

export type TerminalLocalCommand = (typeof terminalLocalCommands)[number]
