import { t } from '../../protocol/src/i18n'
import { askMode, claudeAutoMode, planAccessOption } from './accessModes'

export const terminalPermissionModes = ['default', 'acceptEdits', 'plan', 'auto'] as const
export type TerminalPermissionMode = typeof terminalPermissionModes[number]

// 共用 Claude 的访问模式文案。acceptEdits 只允许自动编辑文件，不能映射为完全访问。
const permissionOptions = {
  default: askMode,
  auto: claudeAutoMode,
  plan: planAccessOption,
  acceptEdits: { label: t('自动接受编辑'), hint: t('自动接受文件编辑，其他操作仍按规则审批') },
}

export function terminalPermissionLabel(mode: TerminalPermissionMode): string {
  return permissionOptions[mode].label
}

export function terminalPermissionHint(mode: TerminalPermissionMode): string {
  return permissionOptions[mode].hint
}

const modes = new Map<string, TerminalPermissionMode>([
  ['manual mode on', 'default'], ['accept edits on', 'acceptEdits'],
  ['plan mode on', 'plan'], ['auto mode on', 'auto'],
])

// 只认输入区下方的 Claude 原生状态标记。缺少标记不能推断是默认模式。
export function terminalPermissionMode(lines: string[] | null): TerminalPermissionMode | undefined {
  if (!lines) return
  let current: TerminalPermissionMode | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (/^─{8}/u.test(line)) return current
    // 本地斜杠命令执行期间，Hook 仍可能处于 idle，底栏却已显示可以中断。
    if (/esc to interrupt/iu.test(line)) return
    const label = /^(?:⏸|⏵⏵)\uFE0F?\s+(.+? on)(?:\s|$)/u.exec(line)?.[1]
    if (!label) continue
    if (current || !modes.has(label)) return
    current = modes.get(label)
  }
}
