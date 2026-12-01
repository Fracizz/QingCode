import type { SlashCommandView } from '@qn/codex-client'

/** 斜杠后的查询词按名称和说明过滤原生命令；名称前缀命中的排前面。 */
export function matchingSlashCommands(commands: readonly SlashCommandView[], query: string): SlashCommandView[] {
  const matches = commands.filter(({ name, description }) =>
    name.toLowerCase().includes(query) || description.toLowerCase().includes(query))
  return query ? matches.sort((a, b) => Number(b.name.toLowerCase().startsWith(query)) - Number(a.name.toLowerCase().startsWith(query))) : matches
}
