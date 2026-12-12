import { t } from '@qn/codex-client'
import { Search } from 'lucide-react'
import { useContext } from 'react'
import { ChatFindTrigger } from './ChatFind'
import { IconButton } from './ui'

export function ChatFindButton() {
  const trigger = useContext(ChatFindTrigger)
  return trigger && (
    <IconButton {...trigger} label={t('查找对话正文')} tooltipSide="bottom" aria-keyshortcuts="Control+f Meta+f">
      <Search size={15} aria-hidden />
    </IconButton>
  )
}
