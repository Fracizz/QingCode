import { useId, useRef, useState } from 'react'
import { Trash2, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { IconButton } from '../../components/ui'
import { readBrowserAddressHistory, rememberBrowserAddress, writeBrowserAddressHistory } from '../../lib/browserAddresses'

export function useBrowserAddressHistory(target: string) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [entries, setEntries] = useState(readBrowserAddressHistory)
  const update = (next: typeof entries) => {
    writeBrowserAddressHistory(next)
    setEntries(next)
  }
  return {
    id, trigger,
    urls: entries.filter((entry) => entry.target === target).map((entry) => entry.url),
    hasEntries: entries.length > 0,
    remember: (value: string) => setEntries(rememberBrowserAddress(target, value, entries)),
    remove: (url: string) => update(entries.filter((entry) => entry.target !== target || entry.url !== url)),
    clear: () => update([]),
  }
}

export function BrowserAddressHistory({ history, query, onChoose, onClose }: {
  history: ReturnType<typeof useBrowserAddressHistory>
  query: string
  onChoose: (url: string) => void
  onClose: () => void
}) {
  const matches = history.urls.filter((url) => url.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <section id={history.id} aria-label={t('地址历史')}
      className="qn-scroll min-h-0 max-h-48 overflow-auto border-b border-qn-border bg-qn-panel p-1"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.stopPropagation()
        onClose()
        history.trigger.current?.focus()
      }}>
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <span className="text-ui-xs text-qn-muted">{t('最近输入的地址')}</span>
        <IconButton size="sm" label={t('清空地址历史')} danger disabled={!history.hasEntries}
          onClick={() => history.clear()}><Trash2 size={14} /></IconButton>
      </div>
      {matches.length > 0 ? <ul>{matches.map((url) => <li key={url} className="flex items-center rounded-md pr-2 hover:bg-qn-hover">
        <button type="button" className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-ui-sm text-qn-text"
          onClick={() => onChoose(url)}>{url}</button>
        <IconButton size="sm" label={t('删除地址 {url}', { url })} onClick={() => {
          history.remove(url)
          history.trigger.current?.focus()
        }}><X size={14} /></IconButton>
      </li>)}</ul> : <p className="px-2 py-2 text-ui-sm text-qn-muted">{t('暂无匹配的地址记录')}</p>}
    </section>
  )
}
