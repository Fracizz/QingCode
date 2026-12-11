import { AGENT_CAPABILITIES, attentionStatus, isTerminalRunning, sessionStatusLabels, t, terminalThreadStatus, translateMessage, type SessionStatus } from '@qn/codex-client'
import { Archive, Ellipsis, FileText, GitBranch, Pencil, Pin, PinOff } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { useTerminalThreadLink } from '../agentTerminals'
import { sessionKey } from '../agents'
import { copyWithFeedback } from '../clipboard'
import { formatTime, friendlyError } from '../state'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import { ARCHIVE_ACTION_WIDTH, threadSwipeAxis, threadSwipeOffset } from '../threadSwipe'
import { canContinueInTerminal, focusTerminal, launchTerminal, threadOpenRoute } from '../terminalLaunch'
import { toast } from '../toast'
import type { Project } from '../types'
import {
  changeThreadPreference, recentThreadStatus, renameCachedThread, threadPreferenceKey,
  threadPreviewLine, useWorkspace, useWorkspacePreferences, type WorkspaceThread,
} from '../workspace'
import { TerminalIcon } from './TerminalIcon'
import { AgentTag, Badge, Button, Dialog, LoadingIcon, Note, SheetAction } from './ui'

const statusTone: Record<SessionStatus, 'muted' | 'accent' | 'warn' | 'danger'> = {
  idle: 'muted', running: 'accent', pending: 'warn', input: 'warn', completed: 'muted',
  failed: 'danger', interrupted: 'muted', unread: 'accent',
}
const QUIET_STATUS = new Set<SessionStatus>(['idle', 'completed', 'interrupted'])
const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined
let textMetrics: CanvasRenderingContext2D | null | undefined

function throughFirstDifference(line: string, sharedLength: number): string {
  let end = sharedLength
  for (const character of line.slice(sharedLength)) {
    end += character.length
    if (character.trim()) break
  }
  const cluster = graphemes?.segment(line).containing(end - 1)
  return line.slice(0, cluster ? cluster.index + cluster.segment.length : end)
}

function truncatesBeforeDifference(line: HTMLElement, distinctPrefix: string): boolean {
  const width = line.clientWidth
  if (!width || line.scrollWidth <= width) return false
  textMetrics ??= line.ownerDocument.createElement('canvas').getContext('2d')
  if (!textMetrics) return false
  const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(line)
  textMetrics.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`
  return textMetrics.measureText(`${distinctPrefix}…`).width > width
}

function useRepeatedPreview(title: string, preview: string) {
  const titleLine = useRef<HTMLSpanElement>(null)
  const previewLine = useRef<HTMLSpanElement>(null)
  const [hidePreview, setHidePreview] = useState(false)

  useLayoutEffect(() => {
    const titleNode = titleLine.current
    const previewNode = previewLine.current
    const normalizedTitle = title.replace(/\s+/g, ' ').trim()
    let sharedLength = 0
    for (const character of normalizedTitle) {
      if (!preview.startsWith(character, sharedLength)) break
      sharedLength += character.length
    }
    if (!titleNode || !previewNode || !sharedLength) {
      setHidePreview(false)
      return
    }

    // 字号和可用宽度各不相同，任一行的差异被省略时，预览就只会重复可见的开头。
    const titlePrefix = throughFirstDifference(normalizedTitle, sharedLength)
    const previewPrefix = throughFirstDifference(preview, sharedLength)
    const update = () => setHidePreview(truncatesBeforeDifference(titleNode, titlePrefix)
      || truncatesBeforeDifference(previewNode, previewPrefix))
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(titleNode)
    observer.observe(previewNode)
    return () => observer.disconnect()
  }, [title, preview])

  return { titleLine, previewLine, hidePreview }
}

type WorkspaceThreadRowProps = {
  thread: WorkspaceThread
  onOpen: () => void
  selected?: boolean
  /** 会话所在项目；有它时，正在 Agent 终端里运行的会话点开转到终端 */
  project?: Project
}

export function WorkspaceThreadRow({ thread, onOpen, selected, project }: WorkspaceThreadRowProps) {
  if (!thread.localDraftId) return <RemoteThreadRow thread={thread} onOpen={onOpen} selected={selected} project={project} />
  return (
    <div className="qn-thread-row">
      <button type="button" className="qn-row qn-list-row qn-thread-content" aria-current={selected ? 'true' : undefined} onClick={onOpen}>
        <span className="qn-row-copy">
          <span className="qn-list-primary truncate">{thread.title}</span>
          {thread.preview && <span className="qn-subtitle qn-thread-preview block">{thread.preview}</span>}
          <span className="mt-0.5 flex"><AgentTag agent={thread.agent} /></span>
        </span>
      </button>
    </div>
  )
}

function RemoteThreadRow({ thread, onOpen, selected = false, project }: WorkspaceThreadRowProps) {
  const desktopId = useApp((s) => s.activeId)
  const canBranchInTerminal = useApp(({ agentSettings }) => canContinueInTerminal(agentSettings, thread.agent)
    && agentSettings?.agents[thread.targetId]?.[thread.agent]?.enabled !== false)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const terminal = useTerminalThreadLink(desktopId, project?.targetId, project?.id, thread.agent, thread.id)
  const opening = useApp(({ openingThread }) => openingThread?.desktopId === desktopId
    && openingThread.targetId === thread.targetId && openingThread.agent === thread.agent && openingThread.threadId === thread.id)
  const archiveConversation = useApp((s) => s.archiveConversation)
  const renameConversation = useApp((s) => s.renameConversation)
  const preference = useWorkspacePreferences()?.threads[threadPreferenceKey(thread.targetId, thread.agent, thread.id)]
  const unread = useWorkspace((s) => desktopId ? s.threads[desktopId]?.find((item) =>
    item.id === thread.id && item.agent === thread.agent && item.targetId === thread.targetId && item.projectId === thread.projectId,
  )?.unread : undefined)
  // 只订阅派生出的状态字符串：订阅整个线程视图时，流式增量每次都会让这一行重渲染。
  const attention = useAttention((snapshot) => desktopId ? snapshot[attentionScope(desktopId, thread.targetId)]
    ?.find(({ agent, threadId }) => agent === thread.agent && threadId === thread.id) : undefined)
  const chatStatus = attentionStatus(attention, useApp((s) => {
    const threads = s.sessions[sessionKey(thread.targetId, thread.agent)]?.state.threads
    return recentThreadStatus({ ...thread, unread: unread ?? thread.unread }, threads)
  }))
  // 在终端里运行时按终端状态显示；手机不跟踪终端是否看过，完成后不另标「有新结果」。
  const status: SessionStatus = terminal
    ? terminalThreadStatus(terminal.status, true) ?? (isTerminalRunning(terminal.status, terminal.busy) ? 'running' : 'idle')
    : chatStatus
  const preview = threadPreviewLine(thread.title, thread.preview)
  const { titleLine, previewLine, hidePreview } = useRepeatedPreview(thread.title, preview)
  const row = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const copyRetry = useRef<{ desktopId: string | null; from: HTMLDivElement; path: string } | null>(null)
  const gesture = useRef<{ id: number; x: number; y: number; axis: ReturnType<typeof threadSwipeAxis> } | null>(null)
  const suppressClick = useRef(false)
  const touchTap = useRef<number | undefined>(undefined)
  const archiveTouch = useRef<{ id: number; x: number; y: number; cancelled: boolean } | null>(null)
  const archivePending = useRef(false)
  const [revealedDesktop, setRevealedDesktop] = useState<string | null>(null)
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const [archiving, setArchiving] = useState(false)
  const [copying, setCopying] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [menu, setMenu] = useState<'actions' | 'rename' | null>(null)
  const [name, setName] = useState(thread.title)
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const revealed = desktopId !== null && revealedDesktop === desktopId
  const offset = dragOffset ?? (revealed ? -ARCHIVE_ACTION_WIDTH : 0)

  useEffect(() => {
    if (!revealed) return
    const closeOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !row.current?.contains(event.target)) setRevealedDesktop(null)
    }
    document.addEventListener('pointerdown', closeOutside, true)
    return () => document.removeEventListener('pointerdown', closeOutside, true)
  }, [revealed])

  function startSwipe(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return
    window.clearTimeout(touchTap.current)
    suppressClick.current = false
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null }
  }

  /** 长按进入拖动排序后，本次触摸只用于排序，不再左滑归档或打开会话。 */
  const sorting = () => row.current?.closest('[data-sorting="true"]') != null

  function moveSwipe(event: PointerEvent<HTMLButtonElement>) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
    if (sorting()) {
      start.axis = 'vertical'
      suppressClick.current = true
      setDragOffset(null)
      return
    }
    const dx = event.clientX - start.x
    if (!start.axis) {
      start.axis = threadSwipeAxis(dx, event.clientY - start.y)
      if (start.axis) suppressClick.current = true
      if (start.axis === 'horizontal' && event.pointerType === 'mouse') {
        event.currentTarget.setPointerCapture(event.pointerId)
      }
    }
    if (start.axis === 'horizontal') setDragOffset(threadSwipeOffset(revealed, dx))
  }

  function finishSwipe(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
    gesture.current = null
    setDragOffset(null)
    if (cancelled || sorting()) {
      suppressClick.current = true
      return
    }
    const dx = event.clientX - start.x
    const axis = start.axis ?? threadSwipeAxis(dx, event.clientY - start.y)
    if (axis === 'horizontal') {
      const end = threadSwipeOffset(revealed, dx)
      setRevealedDesktop(end <= -ARCHIVE_ACTION_WIDTH / 2 ? desktopId : null)
    }
    if (axis) {
      suppressClick.current = true
    } else if (event.pointerType === 'touch') {
      const { currentTarget: button, clientX, clientY } = event
      // 横滑后的首次轻点可能没有合成 click，留出原生点击的派发时间再补一次。
      touchTap.current = window.setTimeout(() => {
        if (!button.isConnected || !button.contains(document.elementFromPoint(clientX, clientY))) return
        suppressClick.current = true
        activate()
      }, 48)
    }
  }

  function activate() {
    if (revealed) setRevealedDesktop(null)
    // 会话仍在终端里运行：转到该终端，不在对话里续用同一会话。
    else if (terminal && project && desktopId) focusTerminal(desktopId, project, terminal.termId)
    // 不提供对话的 Agent（如 Claude）没有对话页，在终端里续接原会话。
    else if (!AGENT_CAPABILITIES[thread.agent].chat) {
      if (project && desktopId && threadOpenRoute(useApp.getState().agentSettings, thread.agent, false) === 'resume') {
        launchTerminal(desktopId, project, { kind: thread.agent, from: thread.id }, thread.title)
      } else toast(t('这个 Agent 只在终端中运行，请在电脑上开启手机终端后再打开。'), { tone: 'warn' })
    }
    else if (!opening) onOpen()
  }

  function startArchiveTouch(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return
    archiveTouch.current = event.pointerType === 'touch'
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, cancelled: false }
      : null
    // WebView 的触摸轻点可能没有合成 click，直接处理手指抬起。
    if (archiveTouch.current) event.preventDefault()
  }

  function trackArchiveTouch(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const touch = archiveTouch.current
    if (!touch || touch.id !== event.pointerId || touch.cancelled) return
    if (cancelled || threadSwipeAxis(event.clientX - touch.x, event.clientY - touch.y)) {
      touch.cancelled = true
    }
  }

  function finishArchiveTouch(event: PointerEvent<HTMLButtonElement>) {
    trackArchiveTouch(event)
    const touch = archiveTouch.current
    if (!touch || touch.id !== event.pointerId || touch.cancelled) return
    touch.cancelled = true
    if (revealed && event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      void archive()
    }
  }

  async function archive() {
    if (archivePending.current) return
    archivePending.current = true
    setArchiving(true)
    setArchiveError(null)
    try {
      await archiveConversation(thread.targetId, thread)
    } catch (err) {
      setArchiveError(t('归档失败。{message}', { message: translateMessage(friendlyError(err, t('请重试'))) }))
    } finally {
      archivePending.current = false
      setArchiving(false)
    }
  }

  async function rename() {
    const title = name.trim()
    if (!desktopId || !title || renaming) return
    setRenaming(true)
    setRenameError(null)
    try {
      const connection = useApp.getState().connections.find((item) => item.id === desktopId)
      const saved = await renameConversation(thread.targetId, thread.id, title, thread.agent)
      if (connection && useApp.getState().connections.some((item) => item.id === desktopId && item.fp === connection.fp)) {
        changeThreadPreference(desktopId, thread, { title: saved === 'local' ? title : undefined })
        if (saved === 'native') renameCachedThread(desktopId, thread, title)
      }
      setMenu(null)
    } catch (err) {
      setRenameError(friendlyError(err, t('重命名失败')))
    } finally {
      setRenaming(false)
    }
  }

  async function copyStoragePath() {
    const from = actions.current
    if (!from || copying) return
    const isCurrent = () => from === actions.current && useApp.getState().activeId === desktopId
    const retry = copyRetry.current
    copyRetry.current = null
    setCopying(true)
    try {
      // 浏览器可能要求在点按时立即写入剪贴板，重试只复用当前菜单已读取的路径。
      const path = retry?.from === from && retry.desktopId === desktopId
        ? retry.path : await useApp.getState().readStoragePath(thread.targetId, thread)
      if (!isCurrent()) return
      if (!path) {
        toast(t('当前对话没有可用的存储路径'), { tone: 'warn' })
        return
      }
      const copied = await copyWithFeedback(path, { from, showSuccessInApp: true,
        success: t('已复制对话存储路径'), failure: t('复制失败，请再次点按复制') })
      if (!isCurrent()) return
      if (copied) setMenu(null)
      else copyRetry.current = { desktopId, from, path }
    } catch (error) {
      if (isCurrent()) toast(translateMessage(friendlyError(error, t('复制失败'))), { tone: 'error' })
    } finally {
      setCopying(false)
    }
  }

  return (
    <div className="qn-thread-row" ref={row} onBlur={(event) => {
      // 触摸按钮时焦点可能暂时为空，点击行外由 pointerdown 处理。
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setRevealedDesktop(null)
    }}>
      <div className="flex items-center">
        <div className="qn-thread-swipe min-w-0 flex-1">
          <button type="button" className="qn-row qn-list-row qn-thread-content" aria-current={selected ? 'true' : undefined}
            aria-busy={opening}
            data-dragging={dragOffset !== null} style={{ transform: offset ? `translateX(${offset}px)` : undefined }}
            onPointerDown={startSwipe} onPointerMove={moveSwipe} onPointerUp={finishSwipe}
            onPointerCancel={(event) => finishSwipe(event, true)} onLostPointerCapture={(event) => {
              if (event.target === event.currentTarget) finishSwipe(event, true)
            }}
            onClick={(event) => {
              window.clearTimeout(touchTap.current)
              if (event.detail !== 0 && suppressClick.current) {
                suppressClick.current = false
                return
              }
              activate()
            }}>
            <span className="qn-row-copy">
              <span className="qn-list-primary qn-thread-title">
                <span ref={titleLine} className="truncate">{thread.title}</span>
                {preference?.pinned && <Pin size={13} className="inline shrink-0 text-qn-muted" aria-label={t('已置顶')} />}
              </span>
              {preview && <span ref={previewLine} className="qn-subtitle qn-thread-preview block"
                data-redundant={hidePreview} aria-hidden={hidePreview || undefined}>{preview}</span>}
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                <AgentTag agent={thread.agent} />
                <span className="qn-subtitle qn-thread-time">{formatTime(thread.updatedAt)}</span>
                {terminal && <span className="inline-flex text-qn-ok" role="img" aria-label={t('在终端中运行，点按转到终端')}>
                  <TerminalIcon /></span>}
                {(thread.forkedFrom || preference?.forked) && (
                  <GitBranch size={12} className="shrink-0 text-qn-muted" role="img" aria-hidden={false} aria-label={t('聊天分支')} />
                )}
              </span>
            </span>
            {/* 空闲、已完成、已中断是常态，不再逐行挂徽标；只标出需要注意的状态。 */}
            {opening ? (
              <span className="qn-row-status text-qn-accent" role="status"><LoadingIcon />{t('打开中…')}</span>
            ) : status === 'running' ? (
              // 与未读圆点一致只留图标，文字交给读屏。
              <LoadingIcon className="text-qn-accent" role="img" aria-hidden={false} aria-label={sessionStatusLabels[status]} />
            ) : status === 'unread' ? (
              <span className="qn-unread-dot shrink-0" role="img" aria-label={sessionStatusLabels[status]} />
            ) : QUIET_STATUS.has(status) ? null : <Badge tone={statusTone[status]}>{sessionStatusLabels[status]}</Badge>}
          </button>
          <button type="button" className="qn-thread-archive qn-archive-action" style={{ width: ARCHIVE_ACTION_WIDTH }}
            aria-label={t('归档 {title}', { title: thread.title })}
            aria-disabled={archiving} aria-busy={archiving} onFocus={() => setRevealedDesktop(desktopId)}
            onPointerDown={startArchiveTouch} onPointerMove={trackArchiveTouch} onPointerUp={finishArchiveTouch}
            onPointerCancel={(event) => trackArchiveTouch(event, true)}
            onLostPointerCapture={(event) => trackArchiveTouch(event, true)}
            onClick={(event) => {
              if (!archiveTouch.current || event.detail === 0) void archive()
            }}>
            {archiving ? t('归档中…') : t('归档')}
          </button>
        </div>
        {desktopId && <Button variant="ghost" className="qn-list-action" aria-label={t('{title} 的对话操作', { title: thread.title })}
          aria-haspopup="dialog" onClick={() => { copyRetry.current = null; setRenameError(null); setMenu('actions') }}><Ellipsis size={18} aria-hidden /></Button>}
      </div>
      {archiveError && <p className="qn-thread-archive-error" role="alert">{archiveError}</p>}
      {menu && desktopId && (
        <Dialog title={menu === 'rename' ? t('重命名对话') : thread.title} onClose={() => { if (!renaming) setMenu(null) }}>
          {menu === 'actions' ? <div ref={actions} className="qn-sheet-actions">
            <SheetAction icon={preference?.pinned ? PinOff : Pin} onClick={() => {
              changeThreadPreference(desktopId, thread, { pinned: !preference?.pinned })
              setMenu(null)
            }}>{preference?.pinned ? t('取消置顶（仅此手机）') : t('置顶（仅此手机）')}</SheetAction>
            <SheetAction icon={Pencil} onClick={() => { setName(thread.title); setMenu('rename') }}>
              {t('重命名')}
            </SheetAction>
            {project && canBranchInTerminal && (
              <SheetAction icon={GitBranch} disabled={!eventsConnected} onClick={() => {
                setMenu(null)
                launchTerminal(desktopId, project, { kind: thread.agent, from: thread.id, fork: true }, thread.title)
              }}>
                {t('在终端中创建分支')}
              </SheetAction>
            )}
            {AGENT_CAPABILITIES[thread.agent].sessionStoragePath && (
              <SheetAction icon={FileText} disabled={copying} onClick={() => void copyStoragePath()}>
                {copying ? t('正在准备复制…') : t('复制对话存储路径')}
              </SheetAction>
            )}
            <SheetAction icon={Archive} className="qn-sheet-action-archive" disabled={archiving} onClick={() => { setMenu(null); void archive() }}>
              {t('归档')}
            </SheetAction>
          </div> : <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void rename() }}>
            <input className="qn-input" aria-label={t('对话名称')} value={name} onChange={(event) => setName(event.target.value)} disabled={renaming} />
            {renameError && <Note tone="error" message={renameError} />}
            <Button variant="primary" type="submit" disabled={renaming || !name.trim()}>{renaming ? t('保存中…') : t('保存')}</Button>
          </form>}
        </Dialog>
      )}
    </div>
  )
}
