import { skillBadgeLabel, t, terminalCommandOptions, type SlashCommandView, type TerminalChatState } from '@qn/codex-client'

/** 斜杠后的查询词按名称和说明过滤原生命令；名称前缀命中的排前面。 */
export function matchingSlashCommands<T extends SlashCommandView>(commands: readonly T[], query: string): T[] {
  const matches = commands.filter(({ name, description }) =>
    name.toLowerCase().includes(query) || description.toLowerCase().includes(query))
  const rank = (name: string) => name === query ? 2 : name.startsWith(query) ? 1 : 0
  return query ? matches.sort((a, b) => rank(b.name.toLowerCase()) - rank(a.name.toLowerCase())) : matches
}

/** CLI 仅提供当前终端的命令和技能，选中后都以正文发送，不调用结构化对话的本地命令。 */
export function matchingTerminalCommands(state: TerminalChatState | null, query: string, skillsOnly = false) {
  return matchingSlashCommands([
    ...(skillsOnly ? [] : terminalCommandOptions(state)).map((command) => ({ ...command, badge: t('Agent内置') })),
    ...(state?.skills ?? []).map((skill) => ({ ...skill, badge: skillBadgeLabel(skill.scope) })),
  ], query)
}
