import '@xterm/xterm/css/xterm.css'
import type { TermInfo } from '@qn/protocol'
import { ChevronDown, ChevronUp, ClipboardPaste, Copy, MessageSquarePlus, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '@qn/codex-client'
import { SearchField } from '../../components/SearchField'
import { ErrorNote, IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import { addProjectTerminalQuote } from '../composer/projectMention'
import { useSetting } from '../settings/settingsStore'
import { terminalScope, useTerminalDock } from './dockState'
import { initialTerminalStatus, mountTerminalSession } from './terminalSession'

export default function TerminalView({
  targetId,
  cwd,
  info,
  ready,
  visible,
  actionsHost,
}: {
  targetId: string
  cwd: string
  info: TermInfo
  ready: boolean
  visible: boolean
  actionsHost: HTMLDivElement | null
}) {
  const host = useRef<HTMLDivElement>(null)
  const session = useRef<ReturnType<typeof mountTerminalSession> | null>(null)
  const original = useRef(info)
  const fontSize = useSetting((settings) => settings.general.terminalFontSize)
  const fontFamily = useSetting((settings) => settings.general.terminalFontFamily)
  const [status, setStatus] = useState(() => initialTerminalStatus(info))
  const [searchOpen, setSearchOpen] = useState(false)
  const [hasSelection, setHasSelection] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(true)
  const searchInput = useRef<HTMLInputElement>(null)

  const openSearch = () => {
    setSearchOpen(true)
    searchInput.current?.focus()
  }

  useEffect(() => {
    if (!host.current) return
    const mounted = mountTerminalSession(host.current, targetId, original.current, setStatus, openSearch, setHasSelection)
    session.current = mounted
    return () => {
      session.current = null
      mounted.dispose()
    }
  }, [targetId])
  useEffect(() => session.current?.setReady(ready), [ready])
  useEffect(() => session.current?.setVisible(visible), [visible])
  useEffect(() => session.current?.setFont(fontSize, fontFamily), [fontSize, fontFamily, targetId])

  useEffect(() => {
    if (searchOpen && visible) searchInput.current?.focus()
  }, [searchOpen, visible])

  const find = (value: string, backward = false, incremental = false) =>
    setFound(session.current?.find(value, backward, incremental) ?? false)
  const closeSearch = () => {
    setSearchOpen(false)
    setQuery('')
    session.current?.clearSearch()
  }
  const quoteSelection = () => {
    const selected = session.current?.selection().trim()
    if (!selected) return
    if (selected.length > 16000) {
      useTargets.setState({ notice: t('所选终端输出超过 16000 字符，请缩小选区。') })
      return
    }
    if (addProjectTerminalQuote(targetId, cwd, selected)) {
      useTerminalDock.getState().remember(terminalScope(targetId, cwd), { expanded: false })
    } else {
      useTargets.setState({ notice: t('请先打开当前项目的对话') })
    }
  }
  const exitLabel = status.exit && (
    status.exit.signal ? t('终端已退出（{signal}）', { signal: status.exit.signal })
      : status.exit.code !== null ? t('终端已退出（退出码 {code}）', { code: status.exit.code }) : t('终端已退出')
  )

  return (
    <div className={cn('absolute inset-0 flex min-h-0 flex-col', !visible && 'invisible pointer-events-none')} aria-hidden={!visible} data-terminal-input>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 text-ui-xs text-qn-muted not-empty:px-2 not-empty:py-0.5" aria-live="polite">
        {exitLabel && <span>{exitLabel}</span>}
        {status.attaching && <span>{t('正在接回终端…')}</span>}
        {status.historyLost && <span className="text-qn-warn">{t('部分历史输出已丢失')}</span>}
        {!status.supportsResize && <span>{t('当前终端尺寸固定')}</span>}
      </div>
      {visible && actionsHost && createPortal(<>
        <IconButton size="sm" label={t('复制选中内容（Ctrl Shift C）')} onClick={() => void session.current?.copy()}>
          <Copy size={13} />
        </IconButton>
        <IconButton size="sm" label={t('将选中的终端输出添加到对话')} disabled={!hasSelection}
          onMouseDown={(event) => event.preventDefault()} onClick={quoteSelection}>
          <MessageSquarePlus size={13} />
        </IconButton>
        <IconButton size="sm" label={t('粘贴（{shortcut}）', { shortcut: window.qn?.platform === 'darwin' ? '⌘V' : 'Ctrl+V' })}
          disabled={!status.writable} onClick={() => void session.current?.paste()}>
          <ClipboardPaste size={13} />
        </IconButton>
        <IconButton size="sm" label={t('搜索终端（Ctrl Shift F）')} aria-expanded={searchOpen} onClick={openSearch}>
          <Search size={13} />
        </IconButton>
      </>, actionsHost)}
      {status.error && (
        <div className="shrink-0 px-2">
          <ErrorNote
            message={status.error}
            onRetry={ready && status.attachFailed ? () => session.current?.attach() : undefined}
            onClose={() => session.current?.dismissError()}
          />
        </div>
      )}
      {searchOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-qn-border px-2 pb-1">
          <SearchField
            ref={searchInput}
            boxed
            label={t('搜索终端输出')}
            type="search"
            value={query}
            placeholder={t('搜索终端输出')}
            className="flex-1"
            inputClassName="h-7 rounded bg-qn-bg py-0 text-ui-sm"
            onChange={(event) => {
              const value = event.target.value
              setQuery(value)
              find(value, false, true)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                closeSearch()
              } else if (event.key === 'Enter') {
                event.preventDefault()
                find(query, event.shiftKey)
              }
            }}
          />
          {query && !found && <span className="text-ui-xs text-qn-muted" role="status">{t('无匹配')}</span>}
          <IconButton size="sm" label={t('上一个匹配')} disabled={!query} onClick={() => find(query, true)}><ChevronUp size={14} /></IconButton>
          <IconButton size="sm" label={t('下一个匹配')} disabled={!query} onClick={() => find(query)}><ChevronDown size={14} /></IconButton>
          <IconButton size="sm" label={t('关闭终端搜索')} onClick={closeSearch}><X size={14} /></IconButton>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={host} className="absolute inset-x-2 inset-y-1" />
      </div>
    </div>
  )
}
