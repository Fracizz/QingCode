import { useId, useRef, useState } from 'react'
import { History, Trash2, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { IconButton } from '../../components/ui'

const HISTORY_KEY = 'qn.browser.address-history'
const HISTORY_LIMIT = 100

type AddressEntry = { target: string; url: string }

function historyUrl(value: string): string | null {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || value.length > 4096) return null
    // 登录回调可能把凭据放在查询参数或片段中，只记住可直接重访的地址。
    return `${url.origin}${url.pathname}`
  } catch {
    return null
  }
}

function readHistory(): AddressEntry[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.flatMap((entry) => {
      if (typeof entry?.target !== 'string' || typeof entry.url !== 'string') return []
      const url = historyUrl(entry.url)
      return url ? [{ target: entry.target, url }] : []
    }).slice(0, HISTORY_LIMIT)
  } catch {
    return []
  }
}

function writeHistory(entries: AddressEntry[]): void {
  try {
    if (entries.length) localStorage.setItem(HISTORY_KEY, JSON.stringify(entries))
    else localStorage.removeItem(HISTORY_KEY)
  } catch {
    // 存储不可用时仍允许浏览网页。
  }
}

export function useBrowserAddressHistory(target: string) {
  const [entries, setEntries] = useState(readHistory)
  const update = (next: AddressEntry[]) => {
    setEntries(next)
    writeHistory(next)
  }
  const remove = (url: string) => entries.filter((entry) => entry.target !== target || entry.url !== url)
  return {
    urls: entries.filter((entry) => entry.target === target).map((entry) => entry.url),
    hasEntries: entries.length > 0,
    remember: (value: string) => {
      const url = historyUrl(value)
      if (url) update([{ target, url }, ...remove(url)].slice(0, HISTORY_LIMIT))
    },
    remove: (url: string) => update(remove(url)),
    clear: () => update([]),
  }
}

export function BrowserAddressHistory({ open, disabled, history, query, onToggle, onChoose }: {
  open: boolean
  disabled: boolean
  history: ReturnType<typeof useBrowserAddressHistory>
  query: string
  onToggle: (open: boolean) => void
  onChoose: (url: string) => void
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const matches = open ? history.urls.filter((url) => url.toLowerCase().includes(query.trim().toLowerCase())) : []
  const close = () => {
    onToggle(false)
    trigger.current?.focus()
  }
  return <>
    <IconButton ref={trigger} size="sm" label={t('地址历史')} disabled={disabled} aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => onToggle(!open)}><History size={14} /></IconButton>
    {open && <section id={id} aria-label={t('地址历史')}
      className="absolute inset-x-0 top-full z-10 max-h-48 overflow-auto rounded-b-lg border border-qn-border bg-qn-panel p-1 shadow-lg"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }}>
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <span className="text-ui-xs text-qn-muted">{t('最近输入的地址')}</span>
        <IconButton size="sm" label={t('清空地址历史')} danger disabled={!history.hasEntries}
          onClick={() => history.clear()}><Trash2 size={14} /></IconButton>
      </div>
      {matches.length > 0 ? <ul>{matches.map((url) => <li key={url} className="flex items-center rounded-md hover:bg-qn-hover">
        <button type="button" className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-ui-sm text-qn-text"
          onClick={() => onChoose(url)}>{url}</button>
        <IconButton size="sm" label={t('删除地址 {url}', { url })} onClick={() => {
          history.remove(url)
          trigger.current?.focus()
        }}><X size={14} /></IconButton>
      </li>)}</ul> : <p className="px-2 py-2 text-ui-sm text-qn-muted">{t('暂无匹配的地址记录')}</p>}
    </section>}
  </>
}
