import { claudeSwitchPrompt, isTerminalModelLabel, terminalEffortCommandLevel } from '../../protocol/src/terminalChat'

export type TerminalCommandPicker =
  | { kind: 'effort'; levels: string[]; selected: string }
  | { kind: 'confirm'; setting: 'effort' | 'model'; target: string }

export const terminalEffortLevels = ['low', 'medium', 'high', 'xhigh', 'max']
const compact = (lines: string[]) => lines.join(' ').trim().replace(/\s+/gu, ' ')

// 2.1.341 在窄屏只显示当前档。宽屏用滑块的列号核对档位，不能把高亮颜色当成光标。
function effortLevel(body: string[]): string | undefined {
  const line = body[1]?.trim()
  if (line === 'low ›') return 'low'
  if (line === '‹ max') return 'max'
  const narrow = /^‹ (medium|high|xhigh) ›$/u.exec(line ?? '')
  if (narrow) return narrow[1]
  // ConPTY 有时用空格擦除行尾，左侧缩进仍用于计算实际档位。
  const bar = body[2]?.trimEnd()
  const labels = body[3]?.trimEnd()
  if (!line || !/^Faster\s+Smarter$/u.test(line) || !bar || !labels ||
      !/^\s*─+▲─+(?:\s+Ultracode\s+off)?$/u.test(bar) ||
      !/^\s*low\s+medium\s+high\s+xhigh\s+max(?:\s+[Tt]ab to toggle)?$/u.test(labels)) return
  const marker = bar.indexOf('▲')
  for (const item of labels.matchAll(/\b(low|medium|high|xhigh|max)\b/gu)) {
    if (marker >= item.index && marker < item.index + item[0].length) return item[0]
  }
}

function pickerBody(lines: string[]): string[] {
  const border = lines.findLastIndex((line) => /^(?:▔{8,}|─{8,})$/u.test(line.trim()))
  return border < 0 ? [] : lines.slice(border + 1).filter((line) => line.trim())
}

/** 仅决定能否等下一帧，不能据此发送按键。 */
export function isEffortRedrawing(lines: string[]): boolean {
  const body = pickerBody(lines)
  return body[0]?.trim() === 'Effort' && !body.some((line) => line.includes('❯'))
}

/** 只接受屏幕末尾完整的原生面板。确认框须同时核对标题、代价说明、选中项和退出说明。 */
export function terminalCommandPicker(lines: string[] | null, command: string, effortTarget?: string): TerminalCommandPicker | undefined {
  if (!lines) return
  const body = pickerBody(lines)
  const effort = command === '/effort' || !!terminalEffortCommandLevel(command)
  if (command === '/effort' && body[0]?.trim() === 'Effort') {
    const selected = effortLevel(body)
    if (!selected) return
    const hints = compact(body.slice(body[1]?.trim().startsWith('Faster') ? 4 : 2))
      .replace(/Ultracode off [Tt]ab to toggle /u, '')
      .replace(/\b(?:Enter|Esc)\b/gu, (key) => key.toLowerCase())
      // 2.1.345 默认档、普通档和最高档各有不同的说明，保留完整的按键提示核验。
      .replace(/^The default effort for this model /u, '')
      .replace(/^~\d+(?:\.\d+)?[x×] the estimated cost of (?:low|medium|high|xhigh|max) \(the default\) /u, '')
      .replace(/^May use excessive tokens resulting in long response times or overthinking\. Use sparingly for the hardest tasks\.(?: \(~\d+(?:\.\d+)?[x×]\))? /u, '')
    if (hints !== '←/→ to adjust · s to use this session only · enter to save · esc to cancel' &&
        !(selected === 'max' && hints === '←/→ to adjust · enter to use this session only · esc to cancel')) return
    return { kind: 'effort', levels: terminalEffortLevels, selected }
  }
  if (effort ? !effortTarget : !command.startsWith('/model ')) return
  const setting = effort ? 'effort' : 'model'
  const text = compact(body).replace(/[Ee]nter to confirm · [Ee]sc to cancel$/u, 'enter to confirm · esc to cancel')
  const target = /❯ 1\. Yes, switch to (.{1,256}?) 2\. No, go back/u.exec(text)?.[1]
  if (!target || !isTerminalModelLabel(target) || (effort && target !== effortTarget)) return
  if (text !== claudeSwitchPrompt(setting, target)) return
  return { kind: 'confirm', setting, target }
}

// 只读 CLI 输入框上方的档位提示和启动横幅。不能拿 /effort 面板里尚未保存的光标当成当前强度。
export function terminalScreenEffort(lines: string[], purpose: 'display' | 'confirmation' = 'display'): string | undefined {
  const bottom = lines.findLastIndex((line) => /^─{8,}$/u.test(line.trim()))
  const top = lines.findLastIndex((line, i) => i < bottom && /^─{8,}$/u.test(line.trim()))
  if (top < 1 || !lines[top + 1]?.trim().startsWith('❯')) return
  // 窄屏可能把 /effort 折到下一行，只检查紧贴输入框的这两行。
  const badgePattern = /^[○◐●◉◈]\s+(low|medium|high|xhigh|max)\s+·\s+\/effort$/u
  const badgeRows = lines.slice(Math.max(0, top - 2), top).map((line) => line.trim())
  const badge = badgePattern.exec(badgeRows.at(-1)!) ?? badgePattern.exec(badgeRows.join(' '))
  if (badge) return badge[1]
  // 横幅只说明启动时的设置，不能确认新的选择或覆盖之后手动切换的值。
  if (purpose === 'confirmation' || lines.slice(0, top).some((line) => /^\s*❯\s*\/(?:effort|model)\b/u.test(line))) return
  const title = lines.findIndex((line) => /^[\s\u2580-\u259f]*Claude Code v\d+\.\d+\.\d+\s*$/u.test(line))
  if (title < 0 || title > 3) return
  const bannerPattern = /^(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)? with (low|medium|high|xhigh|max) effort(?:\s+·|\s*$)/u
  const banner = lines.slice(title + 1, Math.min(title + 4, top))
    .map((line) => line.replace(/^[\s\u2580-\u259f]*/u, '').trimEnd())
  return (bannerPattern.exec(banner[0] ?? '') ?? bannerPattern.exec(banner.join(' ')))?.[1]
}

/** 只用最后一次命令紧接的回显，不能用别名或选择动作推断实际生效值。 */
function commandOutput(lines: string[], command: string): string | undefined {
  const start = lines.findLastIndex((line) => line.trim().startsWith('❯') && line.trim() !== '❯')
  if (start < 0 || lines[start]!.trim().slice(1).trim() !== command) return
  const end = lines.findIndex((line, i) => i > start && /^─{8,}$/u.test(line.trim()))
  if (end < 0) return
  return compact(lines.slice(start + 1, end))
}

/** 面板保存只作用于本次会话，`/effort <档位>` 由 CLI 决定保存范围，括号里的说明不影响档位。 */
export function terminalEffortResult(lines: string[], command = '/effort'): string | undefined {
  const result = commandOutput(lines, command) ?? ''
  return /^⎿ Set effort level to (low|medium|high|xhigh|max)(?: \([^()]{1,160}\))?(?:$|:)/u.exec(result)?.[1]
}

export function terminalEffortStatus(lines: string[]): string | undefined {
  const result = commandOutput(lines, '/effort status') ?? ''
  const explicit = /^⎿ (?:Current effort level|Effort level): (low|medium|high|xhigh|max)(?: \(.+\))?$/u.exec(result)
  if (explicit) return explicit[1]
  const automatic = /^⎿ Effort level: auto(?: \(currently (low|medium|high|xhigh|max)\))?$/u.exec(result)
  if (automatic) return automatic[1] ?? 'auto'
}

export function terminalModelResult(lines: string[], command: string): { model: string; changed: boolean } | undefined {
  const result = commandOutput(lines, command) ?? ''
  // 长 ID 在手机上可能被拆成两行。无法确认完整名称时不展示截断的前缀。
  const [, action, model] = /^⎿ (Set model to|Kept model as) (.+?)(?: and saved as your default for new sessions)?$/u.exec(result) ?? []
  if (model && isTerminalModelLabel(model)) return { model, changed: action === 'Set model to' }
}
