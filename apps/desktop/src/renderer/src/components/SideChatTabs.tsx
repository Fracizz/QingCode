import { sessionStatusLabels, t, type SessionStatus } from '@qn/codex-client'
import { CircleDotDashed, History, X } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { cn } from '../lib/cn'
import { LoadingIcon } from './LoadingIcon'
import { Menu, MenuContent, MenuItem, MenuTrigger } from './primitives'
import { IconButton } from './ui'

export type SideChatTab = { key: string; title: string | null; status: SessionStatus | null; closeDisabled?: boolean }
export type SideChatCloseTarget = { key: string; name?: string }

const attention: Partial<Record<SessionStatus, string>> = {
  pending: 'bg-qn-warn', input: 'bg-qn-warn', failed: 'bg-qn-danger', unread: 'bg-qn-brand',
}

function StatusMark({ status }: { status: SessionStatus | null }) {
  if (status === 'running') return <LoadingIcon size={12} />
  if (status === 'waiting') return <CircleDotDashed size={12} className="shrink-0 text-qn-muted" aria-hidden />
  return status && attention[status] ? <span className={cn('size-1.5 shrink-0 rounded-full', attention[status])} aria-hidden /> : null
}

/** 已关闭的侧聊不占标签，从顶栏菜单重新打开。 */
export function ClosedSideChats({ tabs, onSelect }: { tabs: readonly SideChatTab[]; onSelect: (key: string) => void }) {
  if (!tabs.length) return null
  return (
    <Menu>
      <MenuTrigger asChild><IconButton label={t('已关闭的侧聊')} tooltipSide="bottom"><History size={16} /></IconButton></MenuTrigger>
      <MenuContent align="end" className="qn-scroll max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto">
        {tabs.map(({ key, title, status }) => (
          <MenuItem key={key} icon={<StatusMark status={status} />} onSelect={() => onSelect(key)}
            hint={status && status !== 'idle' ? sessionStatusLabels[status] : undefined}>{title || t('侧边对话')}</MenuItem>
        ))}
      </MenuContent>
    </Menu>
  )
}

/** 同一主聊有多个侧聊时的切换条，主聊侧聊与终端侧聊共用。数量不设上限，放不下时横向滚动。 */
export function SideChatTabs({ tabs, activeKey, onSelect, onClose }: {
  tabs: readonly SideChatTab[]
  activeKey: string
  onSelect: (key: string) => void
  onClose: (target: SideChatCloseTarget) => void
}) {
  const active = useRef<HTMLButtonElement>(null)
  const shown = tabs.length > 1
  useLayoutEffect(() => {
    // 新版 Chromium 的 scrollIntoView 返回 Promise，不能当作清理函数返回。
    void active.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeKey, tabs.length])
  if (!shown) return null
  return (
    <div role="toolbar" aria-label={t('切换侧边对话')}
      className="qn-scroll flex shrink-0 items-center gap-1 overflow-x-auto border-b border-qn-border px-2 pb-1.5">
      {tabs.map(({ key, title, status, closeDisabled }, index) => {
        const name = title || t('侧边对话 {index}', { index: index + 1 })
        const label = status && status !== 'idle' ? t('{label}（{hint}）', { label: name, hint: sessionStatusLabels[status] }) : name
        const selected = key === activeKey
        return (
          <div key={key} className="relative min-w-16 max-w-40 shrink-0">
            <button ref={selected ? active : undefined} type="button" aria-pressed={selected} aria-label={label}
              data-qn-tip={label} data-qn-tip-size="compact"
              className="qn-button-subtle qn-button-sm flex w-full min-w-0 items-center gap-1.5"
              onClick={() => { if (!selected) onSelect(key) }}>
              <StatusMark status={status} />
              <span className="mr-5 truncate" dir="auto">{name}</span>
            </button>
            <IconButton label={t('关闭 {name}', { name })} size="sm" danger className="absolute right-0.5 top-0.5"
              disabled={closeDisabled} onClick={() => onClose({ key, name })}>
              <X size={12} />
            </IconButton>
          </div>
        )
      })}
    </div>
  )
}
