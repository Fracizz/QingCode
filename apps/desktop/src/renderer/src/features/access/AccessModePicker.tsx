import { useRef, useState } from 'react'
import { Modal } from '../../components/ui'
import type { AgentKind } from '../../../../shared/backendApi'
import { t, accessOptions, planAccessOption, type AccessMode, type SessionAccessSelection } from '@qn/codex-client'
import { AccessMenu, AccessMenuItem } from './AccessMenu'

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
  const [confirm, setConfirm] = useState<AccessMode | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const openingConfirmation = useRef(false)
  const available = accessOptions[agent]
  if (!available.length) return null
  const effectiveMode = lockedReason ? 'default' : mode === 'inherit' ? inheritedMode : mode
  const current = effectiveMode === 'plan' ? planAccessOption : available.find((option) => option.mode === effectiveMode)
  const pending = available.find((option) => option.mode === confirm)
  if (!current) return null
  const label = lockedReason
    ? t('{mode}（{reason}）', { mode: current.label, reason: lockedReason })
    : mode === 'inherit' ? t('{mode}（跟随总控）', { mode: current.label }) : current.label
  const tip = deferred
    ? t('访问模式：{mode}，修改从下一轮开始生效', { mode: label })
    : t('访问模式：{mode}', { mode: label })

  return (
    <>
      <AccessMenu mode={current.mode} tip={tip} trigger={trigger} disabled={disabled || Boolean(lockedReason)}
        onCloseAutoFocus={(event) => {
          if (!openingConfirmation.current) return
          // 焦点交给确认框，避免菜单关闭时把它抢回去。
          event.preventDefault()
          openingConfirmation.current = false
        }}>
        {available.map((option) => {
          // 选中与总控相同的档位即恢复跟随总控，菜单只保留三档。
          const next: SessionAccessSelection = option.mode === inheritedMode ? 'inherit' : option.mode
          return (
            <AccessMenuItem key={option.mode} mode={option.mode} selected={effectiveMode === option.mode}
              disabled={!supported && option.mode !== 'default'}
              onSelect={() => {
                if (next === mode) return
                if (next !== 'inherit' && option.warning) {
                  openingConfirmation.current = true
                  setConfirm(option.mode)
                } else onChange(next)
              }}
            >{option.label}</AccessMenuItem>
          )
        })}
      </AccessMenu>
      {pending?.warning && (
        <Modal
          title={t('启用{mode}？', { mode: pending.label })}
          description={pending.warning}
          onClose={() => setConfirm(null)}
          onOpenAutoFocus={(event) => {
            if (!(event.target instanceof HTMLElement)) return
            event.preventDefault()
            event.target.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            trigger.current?.focus({ preventScroll: true })
          }}
          width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirm(null)}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active enabled:active:bg-qn-danger-button-active"
                disabled={disabled || !supported}
                onClick={() => {
                  onChange(pending.mode)
                  setConfirm(null)
                }}
              >{t('启用')}</button>
            </div>
          )}
        >
          {deferred ? t('仅应用于当前对话，从下一轮开始生效。') : t('仅应用于当前对话。')}
        </Modal>
      )}
    </>
  )
}
