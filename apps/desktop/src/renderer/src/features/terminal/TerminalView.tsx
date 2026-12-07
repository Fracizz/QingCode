import '@xterm/xterm/css/xterm.css'
import type { TermInfo } from '@qn/protocol'
import { ArrowDownToLine, ChevronDown, ChevronUp, ClipboardPaste, Copy, Eraser, MessageSquarePlus, ScanText, Search, X } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../components/primitives'
import { SearchField } from '../../components/SearchField'
import { collapseTerminal, showChat } from '../../components/shell/rightPanelActions'
import { ErrorNote, IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { addProjectTerminalQuote } from '../composer/projectMention'
import { useSetting } from '../settings/settingsStore'
import { openFile } from '../workspace/openers'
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
  const [menu, setMenu] = useState<{ selection: string; canClear: boolean } | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(true)
  const searchInput = useRef<HTMLInputElement>(null)
  const keepActionFocus = useRef(false)
  const isMac = window.qn?.platform === 'darwin'
  const pasteShortcut = isMac ? '⌘V' : 'Ctrl+V'

  const openSearch = () => {
    setSearchOpen(true)
    searchInput.current?.focus()
  }

  useEffect(() => {
    if (!host.current) return
    const mounted = mountTerminalSession(host.current, targetId, original.current, setStatus, openSearch, setHasSelection, (location) => {
      const { view } = useDock.getState()
      if (view === 'chat' || view === 'files') collapseTerminal()
      else showChat()
      openFile({ targetId, ...location })
    })
    session.current = mounted
    return () => {
      session.current = null
      mounted.dispose()
    }
  }, [targetId])
  useEffect(() => session.current?.setReady(ready), [ready])
  useEffect(() => {
    session.current?.setVisible(visible)
    if (!visible) setMenu(null)
  }, [visible])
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
  const copyVisibleOutput = async () => {
    const current = session.current
    if (!current) return
    const copied = await current.copyVisibleOutput()
    if (session.current === current) {
      useTargets.setState({ notice: copied === undefined ? t('当前屏幕没有可复制的输出') : copied ? t('已复制') : t('复制失败') })
    }
  }
  const quoteSelection = (selection = session.current?.selection()) => {
    const selected = selection?.trim()
    if (!selected) return false
    if (selected.length > 16000) {
      useTargets.setState({ notice: t('所选终端输出超过 16000 字符，请缩小选区。') })
      return false
    }
    if (addProjectTerminalQuote(targetId, cwd, selected)) {
      useTerminalDock.getState().remember(terminalScope(targetId, cwd), { expanded: false })
      return true
    }
    useTargets.setState({ notice: t('请先打开当前项目的对话') })
    return false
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
        <IconButton size="sm" label={t('复制选中内容（Ctrl Shift C）')} disabled={!hasSelection}
          onMouseDown={(event) => event.preventDefault()} onClick={() => void session.current?.copy()}>
          <Copy size={13} />
        </IconButton>
        <IconButton size="sm" label={t('将选中的终端输出添加到对话')} disabled={!hasSelection}
          onMouseDown={(event) => event.preventDefault()} onClick={() => quoteSelection()}>
          <MessageSquarePlus size={13} />
        </IconButton>
        <IconButton size="sm" label={t('粘贴（{shortcut}）', { shortcut: pasteShortcut })}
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
        <ContextMenu.Root open={visible && menu !== null} modal={false} onOpenChange={(open) => {
          const current = session.current
          if (open && current) {
            keepActionFocus.current = false
            // 菜单拿到焦点前记住选区，即使后续输出挤走了选中的行也能复制。
            setMenu({ selection: current.selection(), canClear: current.canClearOutput() })
          } else setMenu(null)
        }}>
          <ContextMenu.Trigger asChild disabled={!visible}>
            <div ref={host} className="absolute inset-x-2 inset-y-1" onMouseDownCapture={(event) => {
              // 右键用于打开界面菜单，避免鼠标跟踪模式把这次点击同时交给终端程序。
              if (event.button === 2 || (isMac && event.button === 0 && event.ctrlKey)) {
                event.preventDefault()
                event.stopPropagation()
              }
            }} />
          </ContextMenu.Trigger>
          <ContextMenuContent aria-label={t('终端操作')} data-terminal-input collisionPadding={8}
            className="qn-scroll max-h-(--radix-context-menu-content-available-height) overflow-y-auto"
            onCloseAutoFocus={(event) => {
              if (!visible || keepActionFocus.current) event.preventDefault()
            }}>
            <ContextMenuItem icon={<Copy size={14} />} hint={isMac ? '⌘⇧C' : 'Ctrl+Shift+C'} disabled={!menu?.selection}
              onSelect={() => { if (menu) void session.current?.copy(menu.selection) }}>{t('复制')}</ContextMenuItem>
            <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyVisibleOutput()}>{t('复制可见输出')}</ContextMenuItem>
            <ContextMenuItem icon={<ClipboardPaste size={14} />} hint={pasteShortcut} disabled={!status.writable}
              onSelect={() => void session.current?.paste()}>{t('粘贴')}</ContextMenuItem>
            <ContextMenuItem icon={<ScanText size={14} />} onSelect={() => session.current?.selectAll()}>{t('全选')}</ContextMenuItem>
            <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menu?.selection.trim()}
              onSelect={() => { if (menu) keepActionFocus.current = quoteSelection(menu.selection) }}>{t('添加到对话')}</ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem icon={<Search size={14} />} hint={isMac ? '⌘⇧F' : 'Ctrl+Shift+F'} onSelect={() => {
              keepActionFocus.current = true
              openSearch()
            }}>{t('搜索终端输出')}</ContextMenuItem>
            <ContextMenuItem icon={<ArrowDownToLine size={14} />}
              onSelect={() => session.current?.scrollToBottom()}>{t('回到最新输出')}</ContextMenuItem>
            <ContextMenuItem icon={<Eraser size={14} />} disabled={!menu?.canClear || status.attaching}
              onSelect={() => { if (session.current?.clearOutput()) setQuery('') }}>{t('清屏')}</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu.Root>
      </div>
    </div>
  )
}
