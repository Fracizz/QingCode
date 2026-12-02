import { ListTodo, Shield, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react'
import type { SessionAccessMode } from '@qn/codex-client'

/** 访问模式图标：输入区的访问模式按钮与定时任务的权限下拉共用，保证同一档位在两处是同一个图标。 */
export const ACCESS_MODE_ICONS: Record<SessionAccessMode, LucideIcon> = {
  default: Shield, auto: ShieldCheck, fullAccess: ShieldOff, plan: ListTodo,
}

/** 完全访问用划掉的盾牌加警示色，替我批准用警示色，其余跟随当前文字色。 */
export function AccessModeIcon({ mode, size = 16 }: { mode: SessionAccessMode; size?: number }) {
  const Icon = ACCESS_MODE_ICONS[mode]
  const tone = mode === 'fullAccess' ? 'text-qn-danger' : mode === 'auto' ? 'text-qn-warn' : undefined
  return <Icon size={size} aria-hidden className={tone ? `shrink-0 ${tone}` : 'shrink-0'} />
}
