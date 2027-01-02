import { prepareHistory } from '../historyPreload'
import { GitWorkspaceDetails, GitWorkspaceIcon, useGitWorkspace } from '../../../../desktop/src/renderer/src/components/GitWorkspace'
import { LaterPicker } from '../../../../desktop/src/renderer/src/components/LaterPicker'
import { serverRpc as threadRequest } from '../client'
import { hasTerminalDraft, laterAt, subscribeTerminalDrafts, threadTools, AGENT_CAPABILITIES, attentionStatus, isTerminalRunning, sessionStatusLabels, t, terminalThreadStatus, translateMessage, workspaceCwd, type GitWorkspaceInfo, type SessionStatus } from '@qn/codex-client'
import { Clock, Archive, CircleCheck, CircleDotDashed, Ellipsis, Eye, EyeOff, FileText, GitBranch, PenLine, Pencil, Pin, PinOff, SquareX } from 'lucide-react'
import { useSyncExternalStore, useLayoutEffect, useRef, useState } from 'react'
import { closeThreadTerminal, useSeenTerminals, useTerminalThreadExited, useTerminalThreadHibernated, useTerminalThreadLink } from '../agentTerminals'
import { mobileChatEnabled, sessionKey } from '../agents'
import { copyWithFeedback } from '../clipboard'
import { draftKey, formatListTime, friendlyError } from '../state'
import { useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import { setThreadUnread } from '../threadRead'
import { canContinueInTerminal, launchTerminal } from '../terminalLaunch'
import { toast } from '../toast'
import type { Project } from '../types'
import {
  changeThreadPreference, recentThreadStatus, renameCachedThread, threadPreferenceKey,
  threadPreviewLine, useWorkspace, useWorkspacePreferences, workspaceToolsKey, type WorkspaceThread,
} from '../workspace'
import { useSwipeAction } from './useSwipeAction'
import { PullDetails } from './PullDetails'
import { TerminalIcon } from './TerminalIcon'
import { AgentTag, Badge, Button, Dialog, LoadingIcon, Note, SheetAction } from './ui'

const statusTone: Record<SessionStatus, 'muted' | 'accent' | 'warn' | 'danger'> = {
  idle: 'muted', running: 'accent', waiting: 'muted', pending: 'warn', input: 'warn', completed: 'muted',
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
  /** 会话所在项目，用来显示终端状态和提供分支入口。 */
  project?: Project
}

export function WorkspaceThreadRow({ thread, onOpen, selected, project }: WorkspaceThreadRowProps) {
  // 占位行换成正式记录时，收起原终端的手势和确认框。
  if (!thread.localDraftId) return <RemoteThreadRow key={thread.terminalOnlyId} thread={thread} onOpen={onOpen} selected={selected} project={project} />
  return (
    <div className="qn-thread-row">
      <button type="button" className="qn-row qn-list-row qn-thread-content" aria-current={selected ? 'true' : undefined} onClick={onOpen}>
        <span className="qn-row-copy">
          <span className="qn-thread-line"><span className="qn-list-primary qn-thread-title"><span className="truncate">{thread.title}</span></span></span>
          <span className="qn-thread-line qn-thread-meta">
            <AgentTag agent={thread.agent} />
            {thread.preview && <span className="qn-thread-preview">{thread.preview}</span>}
          </span>
        </span>
      </button>
    </div>
  )
}

function RemoteThreadRow({ thread, onOpen, selected = false, project }: WorkspaceThreadRowProps) {
  const desktopId = useApp((s) => s.activeId)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const terminal = useTerminalThreadLink(desktopId, project?.targetId, project?.id, thread.agent, thread.id)
  const hibernated = useTerminalThreadHibernated(desktopId, project?.targetId, project?.id, thread.agent, thread.id)
  // 与 openWorkspaceThread 的去向一致：没有对话入口的会话点开后在终端续接，CLI 未运行时也要标出。
  const opensInTerminal = useApp(({ agentSettings }) => !mobileChatEnabled(agentSettings, thread.targetId, thread.agent)
    && canContinueInTerminal(agentSettings, thread.agent, false))
  const exited = useTerminalThreadExited(desktopId, thread)
  const branchInTerminal = !!terminal || exited || opensInTerminal
  const canBranch = useApp(({ agentSettings }) => agentSettings?.agents[thread.targetId]?.[thread.agent]?.enabled !== false
    && (branchInTerminal ? canContinueInTerminal(agentSettings, thread.agent)
      : AGENT_CAPABILITIES[thread.agent].fork && mobileChatEnabled(agentSettings, thread.targetId, thread.agent)))
  const [forking, setForking] = useState(false)
  const terminalSeen = useSeenTerminals(desktopId, project?.targetId, project?.id)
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
  // 在终端里运行时按终端状态显示；一轮完成后、在手机上看过之前，与电脑侧栏一样标「有新结果」。
  const status: SessionStatus = terminal
    ? terminalThreadStatus(terminal.status, terminalSeen?.[terminal.termId] === true) ?? (isTerminalRunning(terminal.status, terminal.busy) ? 'running' : 'idle')
    : chatStatus
  const isUnread = status === 'unread' || (unread ?? thread.unread) === true
  // 运行中、待处理等状态会盖住未读标记，标了也看不出来，只在空闲时提供「标记为未读」。
  const canMarkUnread = terminal ? terminal.status?.state === 'done' && status === 'idle' : status === 'idle' || status === 'completed'
  const chatUnsent = useApp((s) => !!desktopId && s.draftKeys.includes(draftKey(desktopId, thread.targetId, thread.projectId, thread.agent, thread.id,
    s.connections.find(({ id }) => id === desktopId)?.fp ?? null)))
  // Terminal chat drafts are stored under a scope ending with JSON of [terminal, session].
  const terminalScope = terminal && ':' + JSON.stringify([terminal.termId, thread.id])
  const terminalUnsent = useSyncExternalStore(subscribeTerminalDrafts, () => !!terminalScope && hasTerminalDraft((scope) => scope.endsWith(terminalScope)))
  const unsent = (chatUnsent || terminalUnsent) && !selected
  const targetReady = useApp((s) => s.eventsConnected && s.targetStates[thread.targetId]?.state === 'ready')
  const preview = threadPreviewLine(thread.title, thread.preview)
  const { titleLine, previewLine, hidePreview } = useRepeatedPreview(thread.title, preview)
  const actions = useRef<HTMLDivElement>(null)
  const copyRetry = useRef<{ desktopId: string | null; from: HTMLDivElement; path: string } | null>(null)
  const archivePending = useRef(false)
  const [archiving, setArchiving] = useState(false)
  const [confirmDesktop, setConfirmDesktop] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)
  const closePending = useRef(false)
  const [closing, setClosing] = useState(false)
  /** 待确认关闭的终端；确认期间换了终端时由关闭前的核对拦下。 */
  const [confirmClose, setConfirmClose] = useState<{ desktopId: string; termId: string } | null>(null)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const connection = useApp((s) => s.connections.find(({ id }) => id === desktopId))
  const scope = workspaceToolsKey(connection, thread.targetId)
  const projectReady = targetReady && project?.targetId === thread.targetId && project.id === thread.projectId
  const gitCwd = projectReady && project.trusted && connection ? workspaceCwd(project.path, thread.cwd) : undefined
  const git = useGitWorkspace(scope, gitCwd, async (cwd) => connection
    ? threadRequest<GitWorkspaceInfo | null>(connection, { targetId: thread.targetId, method: 'git.workspaceInfo', params: { cwd } })
    : null)
  const tools = useSyncExternalStore(threadTools.subscribe, () => threadTools.get()[scope])
  const laterEnabled = useMobilePreferences((s) => s.showLater)
  const laterPresets = useMobilePreferences((s) => s.laterPresets)
  const at = laterAt(tools, thread)
  const [pickingLater, setPickingLater] = useState(false)
  const [menu, setMenu] = useState<'actions' | 'rename' | null>(null)
  const [name, setName] = useState(thread.title)
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const cancelPreload = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => () => cancelPreload.current?.(), [desktopId, thread.targetId, thread.agent, thread.id])
  const swipe = useSwipeAction(desktopId, () => { if (!opening && !archiving) onOpen() }, archive)

  async function branch(project: Project) {
    if (!desktopId || forking) return
    setMenu(null)
    if (branchInTerminal) {
      launchTerminal(desktopId, project, { kind: thread.agent, from: thread.id, fork: true }, thread.title)
      return
    }
    setForking(true)
    try {
      if (await useApp.getState().forkConversation({ thread, project })) toast(t('已创建聊天分支'))
    } catch (error) {
      toast(translateMessage(friendlyError(error, t('创建分支失败'))), { tone: 'error' })
    } finally {
      setForking(false)
    }
  }

  async function archive(confirmed = false) {
    if (archivePending.current) return
    archivePending.current = true
    setArchiving(true)
    setArchiveError(null)
    try {
      if (thread.terminalOnlyId) {
        if (desktopId && await closeThreadTerminal(desktopId, thread, confirmed) === 'confirm') setConfirmDesktop(desktopId)
      } else {
        await archiveConversation(thread.targetId, thread)
      }
    } catch (err) {
      setArchiveError(t('归档失败。{message}', { message: translateMessage(friendlyError(err, t('请重试'))) }))
    } finally {
      archivePending.current = false
      setArchiving(false)
    }
  }

  async function closeTerminal(termId: string, confirmed = false) {
    if (!desktopId || closePending.current) return
    closePending.current = true
    setClosing(true)
    setArchiveError(null)
    try {
      if (await closeThreadTerminal(desktopId, thread, confirmed, termId) === 'confirm') setConfirmClose({ desktopId, termId })
    } catch (err) {
      setArchiveError(translateMessage(friendlyError(err, t('关闭终端失败'))))
    } finally {
      closePending.current = false
      setClosing(false)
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
    <div className="qn-thread-row" {...swipe.rowProps}>
      <div className="flex items-center">
        <div className="qn-thread-swipe min-w-0 flex-1">
          <button type="button" className="qn-row qn-list-row qn-thread-content" aria-current={selected ? 'true' : undefined}
            ref={git.ref} aria-busy={opening} {...swipe.contentProps}
            onPointerDownCapture={(event) => {
              if (!swipe.revealed && !terminal && !thread.terminalOnlyId && !opening && !archiving &&
                event.pointerType === 'touch' && event.isPrimary && event.button === 0) {
                cancelPreload.current = prepareHistory(useApp.getState, thread)
              }
            }}
            onPointerMoveCapture={() => cancelPreload.current?.()} onPointerCancelCapture={() => cancelPreload.current?.()}>
            <span className="qn-row-copy">
              <span className="qn-thread-line">
                <span className="qn-list-primary qn-thread-title" data-unread={isUnread || undefined}>
                  <span ref={titleLine} className="truncate">{thread.title}</span>
                  {preference?.pinned && <Pin size={13} className="inline shrink-0 text-qn-muted" aria-label={t('已置顶')} />}
                  {unsent && <PenLine size={14} className="inline shrink-0 text-qn-brand" role="img" aria-hidden={false} aria-label={t('有未发送的草稿')} />}
                </span>
                <span className="qn-thread-time">{formatListTime(thread.updatedAt)}</span>
              </span>
              <span className="qn-thread-line qn-thread-meta">
                <AgentTag agent={thread.agent} />
                {git.info && <GitWorkspaceIcon />}
                {/* 与电脑侧栏一致：绿色表示 CLI 正在运行，灰色表示已退出或休眠。 */}
                {terminal ? <span className="inline-flex text-qn-ok" role="img" aria-label={t('在终端中运行，点按转到终端')}>
                  <TerminalIcon /></span>
                  : (opensInTerminal || hibernated) && <span className="inline-flex text-qn-muted" role="img"
                    aria-label={opensInTerminal ? t('终端对话，点按在终端中续接') : t('终端已休眠，点按查看记录')}>
                    <TerminalIcon /></span>}
                {(thread.forkedFrom || preference?.forked) && (
                  <GitBranch size={12} className="shrink-0 text-qn-muted" role="img" aria-hidden={false} aria-label={t('聊天分支')} />
                )}
                {preview && <span ref={previewLine} className="qn-thread-preview"
                  data-redundant={hidePreview} aria-hidden={hidePreview || undefined}>{preview}</span>}
                {/* 空闲、已完成、已中断是常态，不再逐行挂徽标；只标出需要注意的状态。 */}
                <span className="qn-thread-status">
                  {opening && !selected ? (
                    <span className="qn-row-status text-qn-accent" role="status"><LoadingIcon />{t('打开中…')}</span>
                  ) : status === 'running' ? (
                    // 与完成对勾一致只留图标，文字交给读屏。
                    <LoadingIcon className="text-qn-accent" role="img" aria-hidden={false} aria-label={sessionStatusLabels[status]} />
                  ) : status === 'waiting' ? (
                    <CircleDotDashed size={16} className="shrink-0 text-qn-muted" role="img" aria-hidden={false} aria-label={sessionStatusLabels[status]} />
                  ) : status === 'unread' ? (
                    <CircleCheck size={16} className="shrink-0 text-qn-ok" role="img" aria-hidden={false} aria-label={sessionStatusLabels[status]} />
                  ) : QUIET_STATUS.has(status) ? null : <Badge tone={statusTone[status]}>{sessionStatusLabels[status]}</Badge>}
                </span>
              </span>
            </span>
          </button>
          <button type="button" className="qn-thread-archive qn-archive-action"
            aria-label={t('归档 {title}', { title: thread.title })}
            aria-disabled={archiving} aria-busy={archiving} {...swipe.actionProps}>
            {archiving ? t('归档中…') : t('归档')}
          </button>
        </div>
        {desktopId && !thread.terminalOnlyId && <Button variant="ghost" className="qn-list-action" data-hold-menu="" aria-label={t('{title} 的对话操作', { title: thread.title })}
          aria-haspopup="dialog" onClick={() => { copyRetry.current = null; setRenameError(null); git.refresh(); setMenu('actions') }}><Ellipsis size={18} aria-hidden /></Button>}
      </div>
      {archiveError && <p className="qn-thread-archive-error" role="alert">{archiveError}</p>}
      {confirmDesktop && confirmDesktop === desktopId && (
        <Dialog title={t('归档对话')} onClose={() => setConfirmDesktop(null)}>
          <p className="mb-3 text-sm text-qn-muted">{t('归档会关闭终端并中断当前任务。已发送过消息的对话仍会在历史同步后显示。')}</p>
          <div className="qn-compact-actions">
            <Button onClick={() => setConfirmDesktop(null)}>{t('取消')}</Button>
            <Button variant="danger" onClick={() => { setConfirmDesktop(null); void archive(true) }}>{t('归档')}</Button>
          </div>
        </Dialog>
      )}
      {confirmClose && confirmClose.desktopId === desktopId && (
        <Dialog title={t('关闭终端？')} onClose={() => setConfirmClose(null)}>
          <p className="mb-3 text-sm text-qn-muted">{t('关闭终端会中断当前任务。对话记录会保留，之后可以查看或续接。')}</p>
          <div className="qn-compact-actions">
            <Button onClick={() => setConfirmClose(null)}>{t('取消')}</Button>
            <Button variant="danger" onClick={() => { setConfirmClose(null); void closeTerminal(confirmClose.termId, true) }}>{t('关闭')}</Button>
          </div>
        </Dialog>
      )}
      {pickingLater && desktopId && <Dialog title={t('稍后处理')} onClose={() => setPickingLater(false)} dragHandleOnly>
        <LaterPicker at={at} presets={laterPresets} onSave={async (time) => {
          const conn = useApp.getState().connections.find((item) => item.id === desktopId)
          if (!conn) throw new Error('Offline')
          const result = await threadRequest(conn, { targetId: thread.targetId, method: 'thread.later.set',
            params: { agent: thread.agent, threadId: thread.id, at: time } })
          threadTools.update(scope, result)
          setPickingLater(false)
        }} />
      </Dialog>}
      {menu && desktopId && (
        <Dialog title={menu === 'rename' ? t('重命名对话') : thread.title} onClose={() => { if (!renaming) setMenu(null) }}>
          {menu === 'actions' ? <div ref={actions} className="qn-sheet-actions">
            {git.info && <GitWorkspaceDetails info={git.info} />}
            {projectReady && <PullDetails project={project} />}
            <SheetAction icon={preference?.pinned ? PinOff : Pin} onClick={() => {
              changeThreadPreference(desktopId, thread, { pinned: !preference?.pinned })
              setMenu(null)
            }}>{preference?.pinned ? t('取消置顶（仅此手机）') : t('置顶（仅此手机）')}</SheetAction>
            {laterEnabled && tools && !thread.terminalOnlyId && <SheetAction icon={Clock} disabled={!targetReady || (!at && ['pending', 'input', 'failed'].includes(status))}
              onClick={() => { setMenu(null); setPickingLater(true) }}>{t('稍后处理')}{at ? ' · ' + new Date(at).toLocaleString() : ''}</SheetAction>}
            <SheetAction icon={Pencil} onClick={() => { setName(thread.title); setMenu('rename') }}>
              {t('重命名')}
            </SheetAction>
            {!selected && (isUnread || canMarkUnread) && (
              <SheetAction icon={isUnread ? Eye : EyeOff} disabled={!targetReady} onClick={() => {
                setMenu(null)
                void setThreadUnread(desktopId, { ...thread, unread: unread ?? thread.unread }, !isUnread)
              }}>
                {isUnread ? t('标记为已读') : t('标记为未读')}
              </SheetAction>
            )}
            {project && canBranch && (
              <SheetAction icon={GitBranch} disabled={!eventsConnected || forking} onClick={() => void branch(project)}>
                {branchInTerminal ? t('在终端中创建分支') : t('从此聊天创建新分支')}
              </SheetAction>
            )}
            {AGENT_CAPABILITIES[thread.agent].sessionStoragePath && (
              <SheetAction icon={FileText} disabled={copying} onClick={() => void copyStoragePath()}>
                {copying ? t('正在准备复制…') : t('复制对话存储路径')}
              </SheetAction>
            )}
            {terminal && (
              <SheetAction icon={SquareX} disabled={!targetReady || closing || archiving}
                onClick={() => { setMenu(null); void closeTerminal(terminal.termId) }}>
                {t('仅关闭终端')}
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
