import { FilePenLine, ListTodo, Shield, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react'
import type { SessionAccessMode, TerminalPermissionMode } from '@qn/codex-client'

export type AccessIconMode = SessionAccessMode | TerminalPermissionMode

/** 输入区、权限总控和定时任务按档位共用访问模式图标。 */
export const ACCESS_MODE_ICONS: Record<AccessIconMode, LucideIcon> = {
  default: Shield, acceptEdits: FilePenLine, auto: ShieldCheck, fullAccess: ShieldOff, plan: ListTodo,
}

/** 完全访问用划掉的盾牌加警示色，替我批准用警示色，其余跟随当前文字色。 */
export function AccessModeIcon({ mode, size = 16 }: { mode: AccessIconMode; size?: number }) {
  const Icon = ACCESS_MODE_ICONS[mode]
  const tone = mode === 'fullAccess' ? 'text-qn-danger' : mode === 'auto' || mode === 'acceptEdits' ? 'text-qn-warn'
    : mode === 'plan' ? 'text-qn-accent' : undefined
  return <Icon size={size} aria-hidden className={tone ? `shrink-0 ${tone}` : 'shrink-0'} />
}
