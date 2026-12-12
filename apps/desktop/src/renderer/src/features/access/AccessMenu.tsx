import { Check } from 'lucide-react'
import type { ComponentProps, ReactNode, Ref } from 'react'
import { t } from '@qn/codex-client'
import { Menu, MenuContent, MenuItem, MenuTrigger, Tip } from '../../components/primitives'
import { ACCESS_MODE_ICONS, AccessModeIcon, type AccessIconMode } from './accessIcons'

// 主聊、侧聊和终端共用外观。可选档位、确认和实际写入由各自会话决定。
export function AccessMenu({ mode, tip, label, trigger, disabled, onCloseAutoFocus, children }: {
  mode?: AccessIconMode
  tip: string
  label?: string
  trigger?: Ref<HTMLButtonElement>
  disabled: boolean
  onCloseAutoFocus?: ComponentProps<typeof MenuContent>['onCloseAutoFocus']
  children: ReactNode
}) {
  const Icon = ACCESS_MODE_ICONS[mode ?? 'default']
  const tone = mode === 'fullAccess' ? 'danger' : mode === 'plan' ? 'accent'
    : mode === 'auto' || mode === 'acceptEdits' ? 'warn' : 'muted'
  return (
    <Menu>
      <Tip label={tip} align="start">
        <MenuTrigger asChild>
          <button ref={trigger} type="button" aria-label={label ?? tip} aria-description={label ? tip : undefined}
            disabled={disabled} data-tone={tone}
            className="qn-composer-control inline-flex size-8 shrink-0 items-center justify-center rounded-lg">
            <Icon size={18} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />
          </button>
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

export function AccessMenuItem({ mode, selected, ...props }: {
  mode: AccessIconMode
  selected: boolean
} & Pick<ComponentProps<typeof MenuItem>, 'children' | 'disabled' | 'onSelect'>) {
  return <MenuItem {...props} icon={<AccessModeIcon mode={mode} />}
    hint={selected && <Check size={14} aria-hidden className="text-qn-accent" />}
    aria-current={selected || undefined} danger={mode === 'fullAccess'} />
}
