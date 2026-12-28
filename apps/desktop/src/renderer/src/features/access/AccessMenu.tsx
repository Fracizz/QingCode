import { Check } from 'lucide-react'
import { useRef, useState, type ComponentProps, type ReactNode, type Ref } from 'react'
import { t } from '@qn/codex-client'
import { Menu, MenuContent, MenuItem, MenuTrigger, Tip } from '../../components/primitives'
import { Modal } from '../../components/ui'
import { ACCESS_MODE_ICONS, AccessModeIcon, type AccessIconMode } from './accessIcons'

export function AccessButton({ mode = 'default', ...props }: ComponentProps<'button'> & { mode?: AccessIconMode }) {
  const Icon = ACCESS_MODE_ICONS[mode]
  const tone = mode === 'fullAccess' ? 'danger' : mode === 'plan' ? 'accent'
    : mode === 'auto' || mode === 'acceptEdits' ? 'warn' : 'muted'
  return (
    <button type="button" data-tone={tone} {...props}
      className="qn-composer-control inline-flex size-8 shrink-0 items-center justify-center rounded-lg">
      <Icon size={18} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />
    </button>
  )
}

// 主聊、侧聊和终端共用外观。可选档位、确认和实际写入由各自会话决定。
function AccessMenu({ mode, tip, label, trigger, disabled, onCloseAutoFocus, children }: {
  mode?: AccessIconMode
  tip: string
  label?: string
  trigger?: Ref<HTMLButtonElement>
  disabled: boolean
  onCloseAutoFocus?: ComponentProps<typeof MenuContent>['onCloseAutoFocus']
  children: ReactNode
}) {
  return (
    <Menu>
      <Tip label={tip} align="start">
        <MenuTrigger asChild disabled={disabled}>
          <AccessButton ref={trigger} mode={mode} aria-label={label ?? tip} aria-description={label ? tip : undefined} />
        </MenuTrigger>
      </Tip>
      <MenuContent side="top" align="start" aria-label={label ?? t('访问模式')}
        className="qn-chat-float qn-scroll max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto overscroll-contain"
        onCloseAutoFocus={onCloseAutoFocus}>
        {children}
      </MenuContent>
    </Menu>
  )
}

function AccessMenuItem({ mode, selected, note, ...props }: {
  mode: AccessIconMode
  selected: boolean
  note?: string
} & Pick<ComponentProps<typeof MenuItem>, 'children' | 'disabled' | 'onSelect'>) {
  return <MenuItem {...props} icon={<AccessModeIcon mode={mode} />}
    hint={selected ? <Check size={14} aria-hidden className="text-qn-accent" /> : note}
    aria-current={selected || undefined} danger={mode === 'fullAccess'} />
}

export type AccessMenuOption = {
  mode: AccessIconMode
  label: string
  /** 有值时先弹确认框，用户点「启用」后才切换 */
  warning?: string
  disabled?: boolean
  /** 档位右侧的简短说明，如不可用原因 */
  note?: string
  select: () => void
}

/** 档位菜单与放权确认。主聊、侧聊和终端聊天只负责给出各自可用的档位。 */
export function AccessOptionsMenu({ mode, tip, label, disabled, options, scope, confirmLabel, children }: {
  mode?: AccessIconMode
  tip: string
  label?: string
  disabled: boolean
  options: readonly AccessMenuOption[]
  /** 确认框里的生效范围说明 */
  scope: string
  /** 确认按钮文字，缺省为「启用」 */
  confirmLabel?: string
  /** 没有可选档位时的替代内容 */
  children?: ReactNode
}) {
  const [confirm, setConfirm] = useState<AccessIconMode | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const openingConfirmation = useRef(false)
  const pending = options.find((option) => option.mode === confirm && option.warning)
  return (
    <>
      <AccessMenu mode={mode} tip={tip} label={label} trigger={trigger} disabled={disabled}
        onCloseAutoFocus={(event) => {
          if (!openingConfirmation.current) return
          // 焦点交给确认框，避免菜单关闭时把它抢回去。
          event.preventDefault()
          openingConfirmation.current = false
        }}>
        {options.map((option) => (
          <AccessMenuItem key={option.mode} mode={option.mode} selected={mode === option.mode}
            disabled={disabled || option.disabled} note={option.note}
            onSelect={() => {
              if (option.warning) {
                openingConfirmation.current = true
                setConfirm(option.mode)
              } else option.select()
            }}
          >{option.label}</AccessMenuItem>
        ))}
        {children}
      </AccessMenu>
      {pending && (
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
                className="qn-button qn-button-danger"
                disabled={disabled || pending.disabled}
                onClick={() => {
                  pending.select()
                  setConfirm(null)
                }}
              >{confirmLabel ?? t('启用')}</button>
            </div>
          )}
        >
          {scope}
        </Modal>
      )}
    </>
  )
}
