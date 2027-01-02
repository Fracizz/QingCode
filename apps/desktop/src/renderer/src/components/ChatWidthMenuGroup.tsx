import { t } from '@qn/codex-client'
import { Check } from 'lucide-react'
import { useUi } from '../store/ui'
import { MenuGroup, MenuItem, MenuLabel, MenuSeparator } from './primitives'

const CHAT_WIDTH_OPTIONS = [
  { value: 'default', label: t('默认') },
  { value: 'wide', label: t('宽屏') },
  { value: 'full', label: t('全屏') },
] as const

/** 主聊与终端聊天「对话操作」菜单共用的宽度选项，自带上方分隔线。 */
export function ChatWidthMenuGroup() {
  const chatWidth = useUi((s) => s.chatWidth)
  const setChatWidth = useUi((s) => s.setChatWidth)
  return <>
    <MenuSeparator />
    <MenuGroup aria-label={t('聊天宽度')}>
      <MenuLabel>{t('聊天宽度')}</MenuLabel>
      {CHAT_WIDTH_OPTIONS.map(({ value, label }) => (
        <MenuItem
          key={value}
          role="menuitemradio"
          aria-checked={chatWidth === value}
          hint={chatWidth === value ? <Check size={14} aria-hidden /> : undefined}
          onSelect={() => setChatWidth(value)}
        >
          {label}
        </MenuItem>
      ))}
    </MenuGroup>
  </>
}
