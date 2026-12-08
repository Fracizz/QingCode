import { t } from '@qn/codex-client'
import { ArrowDownToLine, ArrowUp, BookOpen, ChevronDown, ChevronUp, ClipboardPaste, Copy, Ellipsis, Keyboard, Minus, Paperclip, Pencil, Plus, Search, TextCursorInput, Type, X } from 'lucide-react'
import type { TermExitInfo, TermInfo } from '@qn/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react'
import { copyWithFeedback } from '../clipboard'
import { projectRpc } from '../projectApi'
import { friendlyError } from '../state'
import { MOBILE_TERMINAL_UPLOAD_BYTES, terminalPastePath } from '../terminalLaunch'
import { useApp } from '../store'
import type { MobileTerminalKey } from '../agents'
import { MAX_TERMINAL_FONT, MIN_TERMINAL_FONT, readTerminalComposer, readTerminalFont, readTerminalQuickKeys, saveTerminalComposer, saveTerminalFont, saveTerminalQuickKeys } from '../terminalPreferences'
import type { Project } from '../types'
import { registerBackHandler } from '../workspace'
import { SearchField } from './SearchField'
import { mountTerminal, type TerminalControls, type TerminalStatus } from './terminalSession'
import { Button, Dialog, Loading, LoadingIcon, Note, SheetAction } from './ui'
import { toast } from '../toast'

const quickKeys = () => [
  ['Esc', '\x1b', 'Esc'], ['Tab', '\t', 'Tab'], ['^C', '\x03', 'Ctrl+C'], ['⇧Tab', '\x1b[Z', 'Shift+Tab'],
  ['↑', '\x1b[A', t('上方向键')], ['↓', '\x1b[B', t('下方向键')], ['⌫', '\x7f', t('退格')],
  ['←', '\x1b[D', t('左方向键')], ['→', '\x1b[C', t('右方向键')],
] as const
const extraKeys = [
  ['Enter', '\r'], ['Home', '\x1b[H'], ['End', '\x1b[F'], ['PgUp', '\x1b[5~'], ['PgDn', '\x1b[6~'],
  ['Ctrl+D', '\x04'], ['Ctrl+L', '\x0c'], ['Ctrl+U', '\x15'], ['Ctrl+Z', '\x1a'], ['Shift+←', '\x1b[1;2D'],
] as const

export function TerminalScreen({ desktopId, project, info, menu, onCloseMenu, onCloseTerminal, onRename, onExit, busy, draft, setDraft }: {
  desktopId: string
  project: Project
  info: TermInfo
  menu: boolean
  onCloseMenu: () => void
  onCloseTerminal: () => void
  onRename: () => void
  onExit: (termId: string, exit: TermExitInfo) => void
  busy: boolean
  draft: string
  setDraft: Dispatch<SetStateAction<string>>
}) {
  const host = useRef<HTMLDivElement>(null)
  const projectRef = useRef(project)
  const infoRef = useRef(info)
  const controls = useRef<TerminalControls | null>(null)
  const connected = useApp((s) => s.eventsConnected)
  const targetState = useApp((s) => s.targetStates[project.targetId]?.state)
  const requestConnect = useApp((s) => s.requestConnect)
  const ready = connected && (targetState === undefined || targetState === 'ready')
  const [status, setStatus] = useState<TerminalStatus>({ attaching: false, writable: false, historyLost: false, exit: info.exit, error: null })
  const [font, setFont] = useState(readTerminalFont)
  const [extra, setExtra] = useState<'keys' | 'font' | 'keySettings' | null>(null)
  const [preferredKeys, setPreferredKeys] = useState(() => readTerminalQuickKeys() ?? quickKeys().map(([name]) => name))
  const [scrolledUp, setScrolledUp] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(true)
  const [selectableText, setSelectableText] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [uploading, setUploading] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const draftInput = useRef<HTMLTextAreaElement>(null)
  const [composerPreferred, setComposerPreferred] = useState(readTerminalComposer)
  // 有未发送草稿（含刚上传的附件路径）时始终展开，避免内容被藏起来。
  const composerOpen = composerPreferred || draft !== ''
  const focusDraft = useRef(false)
  const canUpload = useApp((s) => !!s.agentSettings?.agentTerminals)
  const desktopKeys = useApp((s) => s.agentSettings?.terminalKeys) ?? []

  useEffect(() => {
    if (!host.current) return
    const mounted = mountTerminal(host.current, desktopId, projectRef.current, infoRef.current, setStatus, setScrolledUp)
    controls.current = mounted.api
    return () => { controls.current = null; mounted.dispose() }
  }, [desktopId])
  useEffect(() => controls.current?.online(ready), [ready])
  useEffect(() => {
    if (status.exit) onExit(info.termId, status.exit)
  }, [info.termId, onExit, status.exit])
  useEffect(() => {
    if (!searchOpen) return
    return registerBackHandler(() => {
      controls.current?.search('')
      setQuery('')
      setSearchOpen(false)
    })
  }, [searchOpen])

  const submit = async () => {
    if (writing || !status.writable) return
    setWriting(true)
    const text = draft
    const accepted = await controls.current?.write(text + '\r')
    if (accepted) setDraft((current) => current === text ? '' : current)
    setWriting(false)
  }
  /** 上传到项目 .qingcode/terminal-paste/ 后把路径追加到草稿，由用户确认后再发送。 */
  const upload = async (files: File[]) => {
    if (!files.length || uploading) return
    setUploading(true)
    try {
      const parts: string[] = []
      for (const file of files) {
        if (file.size > MOBILE_TERMINAL_UPLOAD_BYTES) {
          toast(t('{name} 超过 700 KB，无法从手机上传', { name: file.name }), { tone: 'error' })
          continue
        }
        const data = await readBase64(file)
        const { path } = await projectRpc<{ path: string }>(project, 'mobile.term.upload', { name: file.name, data }, desktopId)
        const text = terminalPastePath(path, info.backend)
        if (text) parts.push(text)
        else toast(t('附件路径包含无法安全粘贴的字符'), { tone: 'error' })
      }
      if (parts.length) setDraft((current) => `${current}${current && !/\s$/.test(current) ? ' ' : ''}${parts.join(' ')}`)
    } catch (error) {
      toast(friendlyError(error, t('附件上传失败')), { tone: 'error' })
    } finally {
      setUploading(false)
    }
  }
  const paste = () => {
    void controls.current?.paste().catch((error: unknown) => toast(friendlyError(error, t('无法粘贴剪贴板')), { tone: 'error' }))
  }
  const copy = () => {
    const text = controls.current?.selectedText()
    onCloseMenu()
    if (text) void copyWithFeedback(text, { failure: t('无法复制选区') })
    else toast(t('请先选中要复制的终端文本'), { tone: 'info' })
  }
  const sendWithKeyboard = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey) || event.nativeEvent.isComposing) return
    event.preventDefault()
    void submit()
  }
  const toggleComposer = () => {
    const next = !composerOpen
    // 收起时草稿仍在，需先清空草稿才会真正隐藏；这里只记偏好，避免误删用户输入。
    setComposerPreferred(next)
    saveTerminalComposer(next)
    focusDraft.current = next
    if (!next) controls.current?.focus()
  }
  useLayoutEffect(() => {
    if (!composerOpen || !focusDraft.current) return
    focusDraft.current = false
    draftInput.current?.focus()
  }, [composerOpen])
  const find = (value: string, backwards = false) => setFound(controls.current?.search(value, backwards) ?? false)
  const changeFont = (size: number) => {
    setFont(size)
    saveTerminalFont(size)
    controls.current?.setFont(size)
  }
  const changeKeys = (keys: string[]) => {
    setPreferredKeys(keys)
    saveTerminalQuickKeys(keys)
  }
  const keys = [...quickKeys(), ...extraKeys]
  /** 电脑自定义键：先发文本，需要回车时隔 250ms 再发，与电脑端一致，避免 TUI 把回车并入同一次输入。 */
  const sendDesktopKey = (key: MobileTerminalKey) => {
    const current = controls.current
    if (!current) return
    current.sendKey(key.text)
    if (key.enter) setTimeout(() => { if (controls.current === current) current.sendKey('\r') }, 250)
  }
  const desktopKeyLabel = (key: MobileTerminalKey) => key.name || key.text

  return (
    <>
      {connected && !ready && (
        <Note message={t('目标连接已中断。')} tone="warn"
          actionLabel={targetState !== 'connecting' && targetState !== 'deploying' ? t('连接目标') : undefined}
          onAction={() => requestConnect(project.targetId)} />
      )}
      {status.attaching && <Loading text={t('正在接回终端…')} />}
      {status.exit?.reason === 'hibernated' ? <Note message={t('终端已因空闲休眠，会话已保存。')} />
        : status.exit && <Note message={`${t('终端已退出')}${status.exit.signal ? ` · ${status.exit.signal}`
        : status.exit.code !== null ? ` · ${t('退出码 {code}', { code: status.exit.code })}` : ''}`} />}
      {status.historyLost && <p className="text-xs text-qn-warn">{t('部分历史超出目标的输出缓冲，已显示剩余记录。')}</p>}
      {status.error && <Note message={status.error} tone="error" actionLabel={ready ? t('重试接回') : undefined}
        onAction={() => controls.current?.attach()} />}

      {menu && <Dialog title={t('终端操作')} onClose={onCloseMenu}>
        <div className="qn-sheet-actions">
          <SheetAction icon={Pencil} onClick={onRename}>{t('重命名终端')}</SheetAction>
          <SheetAction icon={ClipboardPaste} disabled={!status.writable} onClick={() => { onCloseMenu(); paste() }}>{t('粘贴到终端')}</SheetAction>
          <SheetAction icon={Copy} onClick={copy}>{t('复制选区')}</SheetAction>
          {canUpload && <SheetAction icon={Paperclip} disabled={!status.writable || uploading}
            onClick={() => { onCloseMenu(); picker.current?.click() }}>{uploading ? t('正在上传附件…') : t('上传图片或文件')}</SheetAction>}
          <SheetAction icon={Search} onClick={() => { onCloseMenu(); setSearchOpen(true) }}>{t('搜索输出')}</SheetAction>
          <SheetAction icon={BookOpen} onClick={() => { onCloseMenu(); setSelectableText(controls.current?.readText() ?? '') }}>{t('阅读输出')}</SheetAction>
          <SheetAction icon={Type} onClick={() => { onCloseMenu(); setExtra('font') }}>{t('终端字号')}</SheetAction>
          <SheetAction icon={Keyboard} onClick={() => { onCloseMenu(); setExtra('keySettings') }}>{t('设置常用快捷键')}</SheetAction>
          <SheetAction icon={X} danger disabled={!connected || busy} onClick={onCloseTerminal}>{t('关闭终端')}</SheetAction>
        </div>
      </Dialog>}
      {searchOpen && (
        <div>
          <div className="flex items-center gap-1">
            <SearchField className="min-w-0 flex-1" label={t('搜索终端输出')} query={query}
              onChange={(value) => { setQuery(value); find(value) }} />
            <div className="qn-header-island">
              <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('上一个匹配')} disabled={!query} onClick={() => find(query, true)}><ChevronUp size={18} aria-hidden /></Button>
              <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('下一个匹配')} disabled={!query} onClick={() => find(query)}><ChevronDown size={18} aria-hidden /></Button>
              <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('关闭')} onClick={() => { setQuery(''); find(''); setSearchOpen(false) }}><X size={18} aria-hidden /></Button>
            </div>
          </div>
          {query && !found && <p role="status" className="mt-1 text-xs text-qn-muted">{t('无匹配')}</p>}
        </div>
      )}
      <div className="qn-terminal-surface">
        <div ref={host} className="qn-terminal-host" aria-label={t('终端输出')} />
        {scrolledUp && <Button className="qn-terminal-follow size-[44px]" aria-label={t('回到最新输出')}
          onClick={() => controls.current?.scrollToBottom()}><ArrowDownToLine size={18} aria-hidden /></Button>}
      </div>
      {selectableText !== null && <Dialog title={t('阅读终端输出')} placement="full" className="qn-terminal-page" onClose={() => setSelectableText(null)}>
        <pre className="qn-terminal-readable" tabIndex={0}>{selectableText || t('暂无终端输出')}</pre>
      </Dialog>}
      <footer className="qn-terminal-footer">
        <div className="qn-terminal-keys" role="group" aria-label={t('终端快捷键')}>
          <Button className="qn-terminal-key-icon" aria-label={t('终端键盘')} disabled={!status.writable}
            onMouseDown={(event) => event.preventDefault()} onClick={() => controls.current?.focus()}>
            <Keyboard size={18} strokeWidth={1.75} aria-hidden />
          </Button>
          <div className="qn-terminal-quick-keys">
            {keys.filter(([name]) => preferredKeys.includes(name)).map(([name, value, label = name]) => (
              <Button key={name} aria-label={t('发送 {key}', { key: label })} onMouseDown={(event) => event.preventDefault()}
                onClick={() => controls.current?.sendKey(value)} disabled={!status.writable}>{name}</Button>
            ))}
            {desktopKeys.map((key, index) => (
              <Button key={`desktop-${index}`} className="max-w-40 truncate"
                aria-label={t('发送 {key}', { key: key.enter ? `${key.text} ↵` : key.text })}
                onMouseDown={(event) => event.preventDefault()} onClick={() => sendDesktopKey(key)}
                disabled={!status.writable}>{desktopKeyLabel(key)}</Button>
            ))}
          </div>
          <Button className="qn-terminal-key-icon" aria-label={t('草稿输入框')} aria-pressed={composerOpen}
            disabled={!status.writable && !composerOpen} onClick={toggleComposer}>
            <TextCursorInput size={18} strokeWidth={1.75} aria-hidden />
          </Button>
          <Button className="qn-terminal-key-icon" aria-label={t('更多终端快捷键')} aria-haspopup="dialog" disabled={!status.writable}
            onClick={() => setExtra('keys')}><Ellipsis size={18} aria-hidden /></Button>
        </div>
        <input ref={picker} type="file" multiple hidden onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          void upload(files)
        }} />
        {composerOpen && <div className="qn-terminal-composer">
          <textarea ref={draftInput} className="qn-textarea min-w-0 flex-1" rows={1} aria-label={t('终端草稿')} value={draft}
            onChange={(event) => setDraft(event.target.value)} onKeyDown={sendWithKeyboard} placeholder={t('输入命令后发送')} />
          <Button variant="primary" className="qn-send-button" aria-label={writing ? t('发送中') : t('发送命令')} aria-busy={writing}
            onClick={() => void submit()} disabled={!status.writable || writing}>
            {writing ? <LoadingIcon size={16} /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
          </Button>
        </div>}
      </footer>
      {extra === 'keys' && <Dialog title={t('更多终端快捷键')} onClose={() => setExtra(null)}>
        <div className="qn-terminal-extra-keys">
          {keys.map(([name, value, label = name]) => (
            <Button key={name} aria-label={t('发送 {key}', { key: label })} disabled={!status.writable}
              onClick={() => { controls.current?.sendKey(value); setExtra(null) }}>{name}</Button>
          ))}
        </div>
        {desktopKeys.length > 0 && <>
          <p className="mt-3 mb-1 text-xs text-qn-muted">{t('电脑终端快捷键')}</p>
          <div className="qn-terminal-extra-keys">
            {desktopKeys.map((key, index) => (
              <Button key={`desktop-${index}`} className="truncate"
                aria-label={t('发送 {key}', { key: key.enter ? `${key.text} ↵` : key.text })} disabled={!status.writable}
                onClick={() => { sendDesktopKey(key); setExtra(null) }}>{desktopKeyLabel(key)}</Button>
            ))}
          </div>
        </>}
      </Dialog>}
      {extra === 'font' && <Dialog title={t('终端字号')} onClose={() => setExtra(null)}>
        <div className="flex items-center justify-center gap-4">
          <Button className="size-[44px]" aria-label={t('缩小终端字号')} disabled={font <= MIN_TERMINAL_FONT} onClick={() => changeFont(font - 1)}>
            <Minus size={18} aria-hidden />
          </Button>
          <output className="min-w-16 text-center tabular-nums" aria-label={t('终端字号')}>{font} px</output>
          <Button className="size-[44px]" aria-label={t('放大终端字号')} disabled={font >= MAX_TERMINAL_FONT} onClick={() => changeFont(font + 1)}>
            <Plus size={18} aria-hidden />
          </Button>
        </div>
      </Dialog>}
      {extra === 'keySettings' && <Dialog title={t('设置常用快捷键')} onClose={() => setExtra(null)}>
        <div className="qn-sheet-options grid-cols-2 gap-1">
          {keys.map(([name, , label = name]) => (
            <label key={name} className="flex min-h-[44px] items-center gap-2 px-2 text-sm">
              <input className="size-4 accent-qn-accent" type="checkbox" checked={preferredKeys.includes(name)}
                aria-label={label} onChange={(event) => changeKeys(event.target.checked
                  ? [...preferredKeys, name] : preferredKeys.filter((key) => key !== name))} />
              {name}
            </label>
          ))}
        </div>
        <div className="mt-2 flex justify-end">
          <Button onClick={() => changeKeys(quickKeys().map(([name]) => name))}>{t('恢复默认快捷键')}</Button>
        </div>
      </Dialog>}
    </>
  )
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error(t('读取文件失败')))
    reader.readAsDataURL(file)
  })
}
