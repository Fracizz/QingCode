import type { AgentKind } from '../../../../shared/backendApi'
import { t, accessOptions, planAccessOption, type AccessMode, type SessionAccessSelection } from '@qn/codex-client'
import { AccessOptionsMenu } from './AccessMenu'

export function AccessModePicker({
  agent, mode, inheritedMode, supported, disabled, deferred = false, lockedReason, onChange,
}: {
  agent: AgentKind
  mode: SessionAccessSelection
  inheritedMode: AccessMode
  supported: boolean
  disabled: boolean
  /** 当前一轮仍在运行：修改从下一轮开始生效，提示里说明。 */
  deferred?: boolean
  /** 有值时锁定为默认档位（如项目未信任），提示里说明原因。 */
  lockedReason?: string
  onChange: (mode: SessionAccessSelection) => void
}) {
  const available = accessOptions[agent]
  if (!available.length) return null
  const effectiveMode = lockedReason ? 'default' : mode === 'inherit' ? inheritedMode : mode
  const current = effectiveMode === 'plan' ? planAccessOption : available.find((option) => option.mode === effectiveMode)
  if (!current) return null
  const label = lockedReason
    ? t('{mode}（{reason}）', { mode: current.label, reason: lockedReason })
    : mode === 'inherit' ? t('{mode}（跟随总控）', { mode: current.label }) : current.label
  const tip = deferred
    ? t('访问模式：{mode}，修改从下一轮开始生效', { mode: label })
    : t('访问模式：{mode}', { mode: label })

  return (
    <AccessOptionsMenu mode={current.mode} tip={tip} disabled={disabled || Boolean(lockedReason)}
      scope={deferred ? t('仅应用于当前对话，从下一轮开始生效。') : t('仅应用于当前对话。')}
      options={available.map((option) => {
        // 选中与总控相同的档位即恢复跟随总控，菜单只保留三档。
        const next: SessionAccessSelection = option.mode === inheritedMode ? 'inherit' : option.mode
        return {
          mode: option.mode,
          label: option.label,
          disabled: !supported && option.mode !== 'default',
          warning: next !== 'inherit' && next !== mode ? option.warning : undefined,
          select: () => { if (next !== mode) onChange(next) },
        }
      })} />
  )
}
