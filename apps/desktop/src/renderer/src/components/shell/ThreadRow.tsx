import { GitWorkspaceDetails, GitWorkspaceIcon, useGitWorkspace } from '../GitWorkspace'
import { serverCall } from '../../features/workspace/serverCall'
import { LaterPicker } from '../LaterPicker'
import { call as threadRequest } from '../../lib/backend'
import { laterAt, threadTools, toolsKey, AGENT_CAPABILITIES, agentResumeCommand, attentionStatus, claudeModelName, modelPickerName, readConversationStoragePath, getLocale, t, isActiveThread, threadDisplayStatus, threadHasActivity, sessionStatusLabels, workspaceCwd, type GitWorkspaceInfo, type SessionStatus } from '@qn/codex-client'
import { memo, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ComponentProps, type ReactNode } from 'react'
import { ContextMenu } from 'radix-ui'
import {
  Archive,
  ArrowRightLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDotDashed,
  CirclePause,
  Clock,
  Copy,
  Eye,
  EyeOff,
  GitBranch,
  GripVertical,
  MessageSquare,
  PanelRightOpen,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  SquareTerminal,
  SquareX,
  Trash2,
} from 'lucide-react'
import { agentLabel, sessionKey } from '../../lib/agents'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { formatTime, terminalRowKey, threadKey, threadPreviewText, type ThreadSummary } from '../../lib/threads'
import { formatRelative } from '../../lib/time'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { currentSideKey, isMainChat, pendingSendKey, runningSideKey, sideChatActivity, useCodex } from '../../store/codex'
import { threadDraftExcerpt, useTerminalUnsent, useThreadUnsent } from '../../store/draftMarks'
import { threadPrefsKey, useModels } from '../../store/models'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useAttention } from '../../store/threadAttention'
import { markThreadUnread } from '../../store/unreadSync'
import { endAgentTerminal, focusAgentConversation, openAgentTerminal, prefersTerminal, terminalResumeRequest } from '../../features/terminal/agentConversation'
import { useSettings } from '../../features/settings/settingsStore'
import { resultRowId } from '../../features/agentctl/viewingConversation'
import { useAgentTerminalBusy, useAgentTerminalHibernated, useAgentTerminalLink, useTerminalSeen, useTerminalStatus, type AgentTerminalEntry } from '../../features/terminal/agentTerminals'
import { isTerminalEngaged, terminalThreadStatus } from '../../features/terminal/terminalStatus'
import { openListedThread } from '../../features/terminal/openListedThread'
import { useTerminalDock, useTerminalLaunch, type TerminalLaunch } from '../../features/terminal/dockState'
import { requestHandoff } from '../../features/handoff/handoffStore'
import { useProjects } from '../../store/projects'
import { PullBadge } from '../../features/workspace/PullBadge'
import { AgentIcon } from '../AgentIcon'
import { LoadingIcon } from '../LoadingIcon'
import { useThreadChangeLabel } from './useThreadChangeLabel'
import type { SidebarSortProps } from './useSidebarSort'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator, floatSurface, menuItemClass, MenuItemContent, Tip } from '../primitives'
import { IconButton, Modal } from '../ui'

type ThreadRowStatus = Exclude<SessionStatus, 'idle' | 'completed'> | 'opening'

const statusIcons: Record<ThreadRowStatus, ReactNode> = {
  running: <LoadingIcon />,
  // 本轮已结束，只是在等后台工作，不转圈。
  waiting: <CircleDotDashed size={14} className="text-qn-muted" aria-hidden />,
  pending: <ShieldAlert size={14} className="text-qn-warn" aria-hidden />,
  input: <MessageSquare size={14} className="text-qn-warn" aria-hidden />,
  failed: <CircleAlert size={14} className="text-qn-danger" aria-hidden />,
  interrupted: <CirclePause size={14} className="text-qn-muted" aria-hidden />,
  // 与失败、中断同用圆形图标，侧栏状态更统一。
  unread: <CircleCheck size={14} className="text-qn-ok" aria-hidden />,
  opening: <LoadingIcon />,
}

function ThreadStatusIcon({ status, label }: { status: ThreadRowStatus | 'idle'; label: string }) {
  // 空闲时保留图标位置，让会话标题与项目名对齐。
  if (status === 'idle') return <span className="size-(--qn-tree-icon-size) shrink-0" aria-hidden />

  return (
    <Tip label={label}>
      <span
        className="flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center"
        role="img"
        aria-label={label}
      >
        {statusIcons[status]}
      </span>
    </Tip>
  )
}

/** An idle row shows the unsent mark in its status slot. Other statuses keep the slot and the mark moves to the row end. */
function RowStatus({ status, label, unsent }: { status: ThreadRowStatus | 'idle'; label: string; unsent: boolean }) {
  return unsent && status === 'idle'
    ? <UnsentMark className="size-(--qn-tree-icon-size) items-center justify-center" />
    : <ThreadStatusIcon status={status} label={label} />
}

function UnsentMark({ className }: { className?: string }) {
  const label = t('有未发送的草稿')
  return (
    <Tip label={label}>
      <span role="img" aria-label={label} className={cn('flex shrink-0 text-qn-brand', className)}><PenLine size={14} aria-hidden /></span>
    </Tip>
  )
}

/** Project list row that opens the new chat page: an unsent new chat, or the hint shown when there are no chats. */
export function NewChatRow({ unsent = false, onClick }: { unsent?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={cn('flex min-h-(--qn-tree-row-height) w-full items-center gap-(--qn-tree-row-inset) rounded-lg py-px pr-2 text-left font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight hover:bg-qn-hover hover:text-qn-text',
        unsent ? 'pl-(--qn-tree-row-start) text-qn-text/80' : 'pl-(--qn-tree-title-start) text-qn-muted')}
      onClick={onClick}
    >
      {unsent && <RowStatus status="idle" label="" unsent />}
      <span className="min-w-0 truncate">{unsent ? t('新对话') : t('暂无对话，开始一个')}</span>
    </button>
  )
}

// 来源图标是行尾的次要信息：平时降低饱和度，悬停或当前行恢复原色。
const ROW_AGENT_CLASS = 'saturate-50 group-hover/thread-row:saturate-100 group-has-[>button[aria-current]]/thread-row:saturate-100'
// 行内操作（悬停、键盘聚焦、菜单打开）出现时让位的行尾元素。
const HIDE_ON_ROW_ACTIONS = 'group-hover/thread-row:hidden group-has-focus-visible/thread-row:hidden group-has-[>button[data-state$=-open]]/thread-row:hidden'

// 时间前有标记时按「59 分钟」/「59m」留最小宽度，标记在各行间对齐；没有标记的行不占这份空间。
const rowTimeClass = (marked: boolean) => cn('shrink-0 text-right text-[length:calc(var(--qn-session-font-size)_-_1px)] tabular-nums',
  marked && (getLocale() === 'en' ? 'min-w-[2.2em]' : 'min-w-[3.4em]'), HIDE_ON_ROW_ACTIONS)

// 所有会话行共用一个每分钟触发的时钟，避免每行各开一个定时器。
let minuteNow = Date.now()
const minuteListeners = new Set<() => void>()
let minuteTimer: ReturnType<typeof setInterval> | null = null
function subscribeMinute(listener: () => void): () => void {
  minuteListeners.add(listener)
  if (!minuteTimer) {
    minuteNow = Date.now()
    minuteTimer = setInterval(() => {
      minuteNow = Date.now()
      for (const notify of minuteListeners) notify()
    }, 60_000)
  }
  return () => {
    minuteListeners.delete(listener)
    if (!minuteListeners.size && minuteTimer) {
      clearInterval(minuteTimer)
      minuteTimer = null
    }
  }
}
function useMinuteNow(): number {
  return useSyncExternalStore(subscribeMinute, () => minuteNow)
}

/** 相对时间单独订阅时钟：每分钟只重绘这段文字，不让整棵会话行一起重绘而卡住终端输入。 */
function RelativeTime({ at }: { at: number }) {
  return <>{formatRelative(at, useMinuteNow())}</>
}

function useThreadWorkspace(targetId: string, cwd?: string) {
  return useGitWorkspace(toolsKey(null, targetId), cwd, (path) => serverCall(targetId, 'git.workspaceInfo', { cwd: path }))
}

/** Mounted when the preview opens, so the excerpt is read at that moment. */
function DraftPreview({ owner }: { owner: Parameters<typeof threadDraftExcerpt>[0] }) {
  const { text, side } = threadDraftExcerpt(owner)
  return (
    <span className="grid gap-1">
      <span className="flex items-center gap-1.5 text-ui-xs text-qn-brand">
        <PenLine size={12} className="shrink-0" aria-hidden />{side ? t('侧边对话有未发送的草稿') : t('有未发送的草稿')}
      </span>
      {text && <span className="line-clamp-3 font-(family-name:--qn-session-font-family) leading-relaxed wrap-anywhere whitespace-pre-line">{text}</span>}
    </span>
  )
}

function ThreadPreview({ thread, targetId, status, statusLabel, sortable, draftOwner, workspace }: {
  workspace: GitWorkspaceInfo | null
  thread: ThreadSummary
  targetId: string
  status: ThreadRowStatus | 'idle'
  statusLabel: string
  sortable: boolean
  /** Set when the chat has an unsent draft. */
  draftOwner?: Parameters<typeof threadDraftExcerpt>[0]
}) {
  const preview = threadPreviewText(thread)
  const { agent, id, createdAt, updatedAt } = thread
  const key = sessionKey(targetId, agent)
  const reportedModel = useCodex((state) => {
    const view = state.sessions[key]?.state.threads[id]
    return view?.lastTurnConfig?.model || thread.model || view?.savedConfig?.model
  })
  const model = useModels((state) => {
    const modelId = reportedModel || state.threadPrefs[threadPrefsKey(targetId, agent, id)]?.seen?.model
    if (!modelId) return undefined
    const option = state.lists[key]?.models.find((item) => item.model === modelId)
    if (option) return modelPickerName(option, agent)
    return agent === 'claude' ? claudeModelName(modelId) : modelId
  })
  const hasDetails = Boolean(model || createdAt) || updatedAt > 0

  return (
    <span className="grid gap-2.5">
      <span className="grid gap-1.5">
        <span className="line-clamp-3 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-snug font-semibold wrap-anywhere">{thread.title}</span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-ui-xs text-qn-muted">
          <AgentIcon agent={thread.agent} label className="pointer-events-none" />
          <span className="inline-flex items-center gap-1.5 rounded-md bg-qn-hover px-1.5 py-0.5">
            {status !== 'idle' && statusIcons[status]}
            {statusLabel}
          </span>
        </span>
      </span>
      {draftOwner && <DraftPreview owner={draftOwner} />}
      {workspace && <GitWorkspaceDetails info={workspace} />}
      {preview && (
        <span className="line-clamp-4 font-(family-name:--qn-session-font-family) leading-relaxed wrap-anywhere whitespace-pre-line text-qn-muted">{preview}</span>
      )}
      {(hasDetails || sortable) && (
        <span className="grid gap-2.5 border-t border-qn-border pt-2.5 text-ui-xs leading-snug text-qn-muted">
          {hasDetails && (
            <span className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 tabular-nums">
              {model && <>
                <span>{t('模型')}</span>
                <span className="text-right wrap-anywhere text-qn-text" dir="ltr">{model}</span>
              </>}
              {createdAt ? <>
                <span>{t('创建时间')}</span>
                <span className="text-right text-qn-text">{formatTime(createdAt, true)}</span>
              </> : null}
              {updatedAt > 0 && <>
                <span>{t('更新时间')}</span>
                <span className="text-right text-qn-text">{formatTime(updatedAt, true)}</span>
              </>}
            </span>
          )}
          {sortable && (
            <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="inline-flex items-center gap-1.5"><GripVertical size={12} aria-hidden />{t('拖动排序')}</span>
              <span className="flex gap-1">
                <kbd className="rounded bg-qn-hover px-1.5 py-0.5 font-sans">Alt+↑</kbd>
                <kbd className="rounded bg-qn-hover px-1.5 py-0.5 font-sans">Alt+↓</kbd>
              </span>
            </span>
          )}
        </span>
      )}
    </span>
  )
}

function ShortcutItem({ hint, ...props }: ComponentProps<typeof ContextMenuItem>) {
  // 菜单打开时按快捷字母直接触发，见 onMenuKeyDown。
  return <ContextMenuItem hint={hint} data-shortcut={typeof hint === 'string' ? hint.toLowerCase() : undefined} {...props} />
}

/** 字母快捷键：找到带 data-shortcut 的项模拟点击，走 Radix 的 onSelect 并自动关闭菜单。 */
function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return
  const item = event.currentTarget.querySelector<HTMLElement>(
    `[data-shortcut="${event.key.toLowerCase()}"]:not([data-disabled])`,
  )
  if (!item) return
  event.preventDefault()
  item.click()
}

/**
 * 侧栏会话行：点击打开；悬停显示置顶/归档；右键菜单提供重命名、置顶、未读、分支、复制、归档、删除。
 * memo + 只订阅派生出的状态字符串：流式增量只改条目文本，状态不变时行不重渲染。
 */
/** 新会话还在创建（等 Agent 启动和 thread/start）时的占位行：样式同当前会话，不可操作。 */
/** 点击新建后、目标还没建好终端前的 Agent 终端对话占位行；终端建好后由下面的终端占位行接续。 */
export function LaunchingTerminalRow({ launch, showAgent = true }: { launch: TerminalLaunch; showAgent?: boolean }) {
  return (
    <div
      role="status"
      aria-busy="true"
      className="qn-pop flex min-h-(--qn-tree-row-height) w-full cursor-default items-center gap-(--qn-tree-row-inset) rounded-lg pl-(--qn-tree-row-start) pr-2 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight text-qn-text/80"
    >
      <ThreadStatusIcon status="opening" label={t('正在启动终端对话')} />
      <span className="min-w-0 flex-1 truncate py-px">{t('新对话')}</span>
      <span className="shrink-0 text-[length:calc(var(--qn-session-font-size)_-_1px)] text-qn-muted">{t('正在启动 {agent}', { agent: agentLabel(launch.agent) })}</span>
      {showAgent && <AgentIcon agent={launch.agent} size={12} />}
    </div>
  )
}

export function PendingThreadRow({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      className="flex min-h-(--qn-tree-row-height) w-full cursor-default items-center gap-(--qn-tree-row-inset) rounded-lg bg-qn-nav-selected pl-(--qn-tree-row-start) pr-2 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight text-qn-text"
    >
      <ThreadStatusIcon status="opening" label={t('正在创建对话')} />
      <span className="min-w-0 flex-1 truncate py-px">{title}</span>
    </div>
  )
}

/**
 * 终端里刚启动、会话还没进入对话列表的 Agent 对话：官方 CLI 写出会话记录、列表刷新到它之前先占位，
 * 点击转到该终端。会话进入列表后由正式的会话行取代，重命名等操作届时才可用；
 * 此时只能关闭终端，不能承诺已归档或删除对话。
 */
export function TerminalPendingThreadRow({ entry, title, targetId, projectCwd, showGit, current, onActivate, sortProps, showAgent = true }: {
  entry: AgentTerminalEntry
  title: string
  targetId: string
  projectCwd: string
  showGit?: boolean
  current?: boolean
  onActivate: () => void
  sortProps?: SidebarSortProps
  showAgent?: boolean
}) {
  const git = useThreadWorkspace(targetId, showGit ? workspaceCwd(projectCwd, entry.cwd) : undefined)
  const terminalBusy = useAgentTerminalBusy(targetId, entry.termId)
  // CLI 还在启动（尚未画出第一屏）时沿用启动中的转圈，与点击后的占位行衔接。
  const launching = useTerminalLaunch(entry.termId) !== null
  const terminalStatus = useTerminalStatus(targetId, entry.termId)
  const status = terminalThreadStatus(terminalStatus, useTerminalSeen(targetId, entry.termId)) ?? (terminalBusy ? 'running' : 'idle')
  const statusLabel = sessionStatusLabels[status]
  const unsent = useTerminalUnsent(targetId, entry.termId) && !current
  const [confirmClose, setConfirmClose] = useState(false)
  const open = (): void => {
    onActivate()
    focusAgentConversation(targetId, projectCwd, entry.kind, entry.termId)
  }
  const close = async (): Promise<void> => {
    try {
      await endAgentTerminal(targetId, entry.termId)
    } catch (error) {
      useTargets.setState({ notice: friendlyError(error, t('关闭终端失败')) })
    }
  }
  // Agent 正在工作、在等用户回应或仍有后台任务时，关闭前先确认，与终端面板的关闭一致。
  const requestClose = (): void => {
    if (isTerminalEngaged(terminalStatus, terminalBusy)) setConfirmClose(true)
    else void close()
  }
  const row = (
    <div
      data-term-row={entry.termId}
      data-result-row={current ? undefined : resultRowId(targetId, terminalRowKey(entry.termId))}
      className={cn('group/thread-row flex min-h-(--qn-tree-row-height) w-full cursor-default items-center gap-(--qn-tree-row-inset) rounded-lg pl-(--qn-tree-row-start) pr-2 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight',
        current ? 'bg-qn-nav-selected text-qn-text' : 'text-qn-text/80 hover:bg-qn-hover hover:text-qn-text',
        sortProps && 'select-none')}
      onPointerDown={sortProps?.onPointerDown}
      onClickCapture={sortProps?.onClickCapture}
      onClick={open}
    >
      <RowStatus status={launching ? 'opening' : status} label={launching ? t('正在启动终端对话') : statusLabel} unsent={unsent} />
      <Tip label={git.info ? <GitWorkspaceDetails info={git.info} /> : title} side="right" align="start">
        <button
          ref={git.ref}
          onPointerEnter={git.refresh}
          onFocus={git.refresh}
          type="button"
          aria-current={current ? true : undefined}
          aria-keyshortcuts={sortProps ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-lg py-px text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
          onKeyDown={sortProps?.onKeyDown}
        >
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {git.info && <GitWorkspaceIcon />}
          {sortProps && (
            <span className="hidden shrink-0 text-qn-muted group-hover/thread-row:block group-has-focus-visible/thread-row:block">
              <GripVertical size={14} aria-hidden />
            </span>
          )}
        </button>
      </Tip>
      <span data-sort-actions className="hidden shrink-0 items-center group-hover/thread-row:flex group-has-focus-visible/thread-row:flex" onClick={(e) => e.stopPropagation()}>
        <IconButton label={t('仅关闭终端')} size="sm" onClick={requestClose}>
          <SquareX size={14} />
        </IconButton>
      </span>
      {unsent && (launching || status !== 'idle') && <UnsentMark className={HIDE_ON_ROW_ACTIONS} />}
      <span role="img" className={cn('flex shrink-0 text-qn-ok', HIDE_ON_ROW_ACTIONS)} aria-label={t('正在终端中运行')} data-qn-tip={t('正在终端中运行，点击转到终端')}>
        <SquareTerminal size={12} aria-hidden />
      </span>
      <span className={cn(rowTimeClass(true), current ? 'text-qn-muted' : 'text-qn-dim')} aria-hidden="true">
        <RelativeTime at={entry.startedAt} />
      </span>
      {showAgent && <AgentIcon agent={entry.kind} size={12} className={ROW_AGENT_CLASS} />}
    </div>
  )
  return (
    <>
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild>{row}</ContextMenu.Trigger>
        <ContextMenuContent>
          <ContextMenuItem icon={<SquareX size={14} />} onSelect={requestClose}>{t('仅关闭终端')}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu.Root>
      {confirmClose && (
        <Modal title={t('关闭终端？')} onClose={() => setConfirmClose(false)} width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmClose(false)}>{t('取消')}</button>
              <button type="button" className="qn-button qn-button-danger" onClick={() => {
                setConfirmClose(false)
                void close()
              }}>{t('关闭')}</button>
            </div>
          )}>
          <p className="text-qn-muted">{t('关闭终端会中断 {agent} 的工作。已保存的对话仍会出现在列表中。', { agent: agentLabel(entry.kind) })}</p>
        </Modal>
      )}
    </>
  )
}

export const ThreadRow = memo(function ThreadRow({
  thread,
  targetId,
  current,
  onActivate,
  sortProps,
  showAgent = true,
  projectCwd,
  showGit,
  deleteTitleSuffix,
}: {
  thread: ThreadSummary
  deleteTitleSuffix?: string
  targetId: string
  /** 所在项目的目录；终端面板按项目目录区分，对话记录里的 cwd 可能分隔符不同。 */
  projectCwd?: string
  showGit?: boolean
  current: boolean
  onActivate: () => void
  sortProps?: SidebarSortProps
  /** 项目内混用多种 Agent 时才逐行标出，单一 Agent 时图标只是重复信息。 */
  showAgent?: boolean
}) {
  const [pickingLater, setPickingLater] = useState(false)
  const scope = toolsKey(null, targetId)
  const tools = useSyncExternalStore(threadTools.subscribe, () => threadTools.get()[scope])
  const laterEnabled = useSettings((state) => state.settings.general.showLater)
  const laterPresets = useSettings((state) => state.settings.general.laterPresets)
  const at = laterAt(tools, thread)
  const changeLabel = useThreadChangeLabel(targetId, thread)
  const openThread = useCodex((s) => s.openThread)
  const openingChat = useCodex(({ openingThread }) => openingThread?.targetId === targetId
    && openingThread.agent === thread.agent && openingThread.threadId === thread.id)
  const resuming = useTerminalDock((state) => state.launches.some((launch) => launch.targetId === targetId
    && launch.agent === thread.agent && launch.resumeThreadId === thread.id))
  const opening = openingChat || resuming
  const renameThread = useCodex((s) => s.renameThread)
  const archiveThread = useCodex((s) => s.archiveThread)
  const deleteThread = useCodex((s) => s.deleteThread)
  const forkThread = useCodex((s) => s.forkThread)
  const key = threadKey(thread.agent, thread.id)
  const setPinned = useThreadPrefs((s) => s.setPinned)
  const forget = useThreadPrefs((s) => s.forget)

  // 切换对话会清除未读，只订阅这一行，避免整台主机上的会话行跟着重绘。
  const pinned = useThreadPrefs((s) => s.byTarget[targetId]?.pinned[key] !== undefined)
  const forked = useThreadPrefs((s) => Boolean(thread.forkedFrom || s.byTarget[targetId]?.forkedFrom?.[key]))
  const ranInTerminal = useThreadPrefs((s) => s.byTarget[targetId]?.terminal?.[key] === true)
  const unread = useThreadPrefs((s) => !current && s.byTarget[targetId]?.unread[key] === true)
  // 会话行只显示状态，正文增量无需重绘这一行。
  const attention = useAttention((snapshot) => snapshot[targetId]?.find(({ agent, threadId }) => agent === thread.agent && threadId === thread.id))
  const activity = attentionStatus(attention, useCodex((s) => threadDisplayStatus(
    s.sessions[sessionKey(targetId, thread.agent)]?.state.threads, thread.id, thread.activity, unread,
  )))
  // 会话仍在终端里运行时，点击转到该终端，不在对话中续用同一会话，避免与 CLI 同写。
  const terminalLink = useAgentTerminalLink(targetId, thread.agent, thread.id)
  const terminalHibernated = useAgentTerminalHibernated(targetId, thread.agent, thread.id)
  // 终端里的 CLI 不经对话协议上报状态，按 daemon 观察到的终端输出显示运行中。
  const terminalBusy = useAgentTerminalBusy(targetId, terminalLink?.termId)
  // 终端里的 CLI 自报等待审批、提问或出错时，侧栏与对话里的待处理状态一致。
  // 一轮完成且终端还没被看到时显示「有新结果」，与对话里的完成提示一致。
  // 正在主区看这个会话（含只读对话页）也算看过：否则行首绿勾与顶栏「运行中」（后台任务仍在跑）互相矛盾。
  const terminalSeen = useTerminalSeen(targetId, terminalLink?.termId) || current
  const terminalReport = useTerminalStatus(targetId, terminalLink?.termId)
  const terminalStatus = terminalThreadStatus(terminalReport, terminalSeen) ?? (terminalBusy ? 'running' : null)
  // 查看结果后，侧栏用空闲状态表示会话正在等待下一条消息。
  const status = terminalStatus ?? (activity === 'completed' ? 'idle' : activity)
  const showOpening = resuming || (openingChat && !current)
  const statusLabel = resuming ? t('正在启动终端对话') : showOpening ? t('正在打开对话') : sessionStatusLabels[status]
  // Agent 正在工作、在等用户回应或仍有后台任务（含只剩后台命令）时，结束前先确认，与终端面板的关闭一致。
  const terminalEngaged = isTerminalEngaged(terminalReport, terminalBusy)
  const running = useCodex((s) => threadHasActivity(status, s.sessions[sessionKey(targetId, thread.agent)]?.state.threads[thread.id])) || terminalEngaged
  // The open chat shows its own composer, so only the other rows are marked.
  const draftOwner = { targetId, agent: thread.agent, threadId: thread.id, termId: terminalLink?.termId }
  const unsent = useThreadUnsent(draftOwner) && !current
  const trailingUnsent = unsent && (showOpening || status !== 'idle')
  // 侧聊状态单独提示，行首状态位仍只表示主聊。
  const sideActivity = useCodex((s) => sideChatActivity(s, { targetId, agent: thread.agent, threadId: thread.id }))
  // 同一行最多一个转圈：主聊已在行首转圈时，侧聊只留面板图标。
  const sideSpinner = sideActivity === 'running' && !opening && status !== 'running'
  const awaitingResponse = status === 'pending' || status === 'input'
  const capabilities = AGENT_CAPABILITIES[thread.agent]

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(thread.title)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmEndTerminal, setConfirmEndTerminal] = useState(false)
  const [endingTerminal, setEndingTerminal] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const gitCwd = showGit && projectCwd ? workspaceCwd(projectCwd, thread.cwd) : undefined
  const git = useThreadWorkspace(targetId, editing || (changeLabel && !deleting) ? undefined : gitCwd)
  const [copyingPath, setCopyingPath] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) return
    // 等右键菜单关闭、焦点归还之后再聚焦，否则会被 Radix 抢回去。
    const timer = setTimeout(() => inputRef.current?.select(), 0)
    return () => clearTimeout(timer)
  }, [editing])

  const selectThread = () => openListedThread(thread, { targetId, cwd: projectCwd ?? thread.cwd })
  const endTerminal = async (): Promise<void> => {
    if (!terminalLink || endingTerminal) return
    setEndingTerminal(true)
    try {
      await endAgentTerminal(targetId, terminalLink.termId)
    } catch (error) {
      useTargets.setState({ notice: friendlyError(error, t('关闭终端失败')) })
    } finally {
      setEndingTerminal(false)
    }
  }
  const requestEndTerminal = (): void => {
    if (terminalEngaged) setConfirmEndTerminal(true)
    else void endTerminal()
  }

  // 右键「在终端中继续」：默认对话方式为终端、且未在对话中查看或运行时续接原会话，否则分出新会话。
  const terminalMode = useSettings((s) => prefersTerminal(s.settings, targetId, thread.agent))
  const chatEnabled = capabilities.chat || (capabilities.sdkChat && !terminalMode)
  // Claude 终端连接只开放元数据与归档操作，不能通过该连接删除会话。
  const canDelete = capabilities.delete && chatEnabled
  const inChat = current || running
  const resumeInTerminal = (): void => {
    // 来自终端、CLI 已退出的会话在对话页只读，没有进程在写，直接续接原会话。
    openAgentTerminal(targetId, projectCwd ?? thread.cwd, ranInTerminal && !running
      ? { kind: thread.agent, from: thread.id }
      : terminalResumeRequest(thread.agent, thread.id, { terminalMode, inChat }), thread.title)
  }

  // 终端对话（终端仍在运行，或会话由终端里的 CLI 写出）的分支也开在新终端里，
  // 由 CLI 自己分出会话，与原终端各写各的；普通对话仍在对话中分支。
  // 不提供对话的 Agent（如 Claude）的会话只在终端里打开和分支。
  const terminalConversation = Boolean(terminalLink) || ranInTerminal || !chatEnabled
  const branchInTerminal = terminalConversation && capabilities.terminalMode
  const branch = (): void => {
    onActivate()
    if (branchInTerminal) openAgentTerminal(targetId, projectCwd ?? thread.cwd, { kind: thread.agent, from: thread.id, fork: true }, thread.title)
    else void forkThread(thread.id, thread.agent)
  }

  const open = (): void => {
    onActivate()
    selectThread()
  }

  // 打开主聊后直接展开它的侧聊；期间切去别的对话则不再展开。
  const openSide = async (): Promise<void> => {
    onActivate()
    await openThread(thread.id, thread.agent)
    const state = useCodex.getState()
    // 行尾图标表示有侧聊在运行，优先展开正在运行的那一个。
    const sideKey = runningSideKey(state, { targetId, agent: thread.agent, threadId: thread.id }) ?? currentSideKey(state)
    const side = state.sideChats[sideKey]
    if (state.openingThread || !isMainChat(state, { targetId, agent: thread.agent, threadId: thread.id })) return
    // 只展开已有的那份侧聊，项目目录还没切过来时不新建空侧聊。
    if (side?.parentThreadId !== thread.id || side.agent !== thread.agent) return
    // 浏览器面板占着右侧时先关掉，侧聊才会露出。
    if (useBrowserPreview.getState().request) closeBrowserPreview()
    if (!side.open) state.selectSideChat(sideKey)
  }

  const migrate = (): void => {
    const cwd = projectCwd ?? thread.cwd
    const project = useProjects.getState().byTarget[targetId]?.projects.find((item) => item.path === cwd)
    if (!project) {
      useTargets.setState({ notice: t('没有找到对话所在的项目') })
      return
    }
    requestHandoff({ project, agent: thread.agent, threadId: thread.id, title: thread.title,
      ...(terminalLink ? { termId: terminalLink.termId } : {}) })
  }

  const beginRename = (): void => {
    setDraft(thread.title)
    setEditing(true)
  }

  const commitRename = async (): Promise<void> => {
    setEditing(false)
    const name = draft.trim()
    if (!name || name === thread.title) return
    await renameThread(thread.id, thread.agent, name)
  }

  // 会话仍在终端里运行时，归档先关闭终端，避免 CLI 继续写入已归档的会话。
  const archiveNow = (allowRunning: boolean): void => {
    // 同一轮事件里可能连续点击两次，渲染前也要核对最新状态。
    if (useCodex.getState().threadChanges.has(pendingSendKey({ targetId, agent: thread.agent, threadId: thread.id }))) return
    void archiveThread(thread.id, thread.agent, {
      targetId, allowRunning,
      ...(terminalLink ? { closeTerminal: () => endAgentTerminal(targetId, terminalLink.termId) } : {}),
    })
  }
  const archive = (): void => {
    if (running) {
      setConfirmArchive(true)
      return
    }
    archiveNow(false)
  }

  const remove = async (): Promise<void> => {
    if (!canDelete || deleting) return
    setDeleting(true)
    const ok = await deleteThread(thread.id, thread.agent, {
      targetId, allowRunning: true,
      ...(terminalLink ? { closeTerminal: () => endAgentTerminal(targetId, terminalLink.termId) } : {}),
    })
    setDeleting(false)
    setConfirmDelete(false)
    if (ok) forget(targetId, key)
  }

  async function copyClaudePath() {
    const sessionId = sessionKey(targetId, thread.agent)
    const session = useCodex.getState().sessions[sessionId]
    const rpc = session?.opened ? session.rpc : undefined
    const isCurrent = () => {
      const current = useCodex.getState().sessions[sessionId]
      return current?.rpc === session?.rpc && current?.opened === session?.opened
    }
    setCopyingPath(true)
    try {
      const path = await readConversationStoragePath(rpc, thread.id, thread.agent)
      if (!isCurrent()) return
      if (!path) {
        useTargets.setState({ notice: t('当前对话没有可用的存储路径') })
        return
      }
      const copied = await copyText(path)
      if (isCurrent()) useTargets.setState({ notice: copied ? t('已复制对话存储路径') : t('复制失败') })
    } catch (error) {
      if (isCurrent()) useTargets.setState({ notice: friendlyError(error, t('复制失败')) })
    } finally {
      setCopyingPath(false)
    }
  }

  const resumeCommand = agentResumeCommand(thread.agent, thread.id)

  if (changeLabel && !deleting) {
    return (
      <div
        role="status"
        className={cn('flex min-h-(--qn-tree-row-height) w-full items-center gap-(--qn-tree-row-inset) rounded-lg pl-(--qn-tree-row-start) pr-2 text-qn-muted',
          current && 'bg-qn-nav-selected')}
      >
        <span className="flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center"><LoadingIcon /></span>
        <span className="min-w-0 flex-1 truncate font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)]">{thread.title}</span>
        <span className="shrink-0 text-ui-sm">{changeLabel}</span>
        {showAgent && <AgentIcon agent={thread.agent} size={12} />}
      </div>
    )
  }

  if (editing) {
    return (
      <div className="flex min-h-(--qn-tree-row-height) items-center pl-(--qn-tree-title-start) pr-1">
        <input
          ref={inputRef}
          value={draft}
          aria-label={t('对话名称')}
          className="qn-input min-h-7 min-w-0 flex-1 px-1.5 py-0 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void commitRename()
            else if (event.key === 'Escape') setEditing(false)
          }}
        />
      </div>
    )
  }

  return (
    <>
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild>
          <div
            data-result-row={current ? undefined : resultRowId(targetId, key)}
            className={cn('group/thread-row flex min-h-(--qn-tree-row-height) w-full cursor-default items-center gap-(--qn-tree-row-inset) rounded-lg pl-(--qn-tree-row-start) pr-2 font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight data-[state=open]:bg-qn-hover',
              current ? 'bg-qn-nav-selected text-qn-text' : 'text-qn-text/80 hover:bg-qn-hover hover:text-qn-text',
              sortProps && 'select-none')}
            onPointerDown={sortProps?.onPointerDown}
            onClickCapture={sortProps?.onClickCapture}
            onClick={(event) => {
              if (event.currentTarget.contains(event.target as Node)) open()
            }}
          >
            <RowStatus status={showOpening ? 'opening' : status} label={statusLabel} unsent={unsent} />
            {/* 预览覆盖行尾时鼠标会离开这一行，卡片打开期间保留行尾布局，避免标题锚点来回移动。 */}
            <Tip
              label={<ThreadPreview workspace={git.info} thread={thread} targetId={targetId} status={showOpening ? 'opening' : status} statusLabel={statusLabel} sortable={Boolean(sortProps)} draftOwner={unsent ? draftOwner : undefined} />}
              side="right"
              align="start"
              className="w-80 max-w-[calc(100vw-16px)] rounded-xl px-3.5 py-3"
            >
              <button
                type="button"
                ref={git.ref}
                onPointerEnter={git.refresh}
                onFocus={git.refresh}
                aria-busy={opening}
                aria-current={current ? 'true' : undefined}
                aria-keyshortcuts={sortProps ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                className="flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-lg py-px text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
                onKeyDown={(event) => {
                  if (event.key === 'F2') beginRename()
                  else sortProps?.onKeyDown?.(event)
                }}
              >
                <span className={cn('min-w-0 flex-1 truncate', unread && 'text-qn-text')}>{thread.title}</span>
                {git.info && <GitWorkspaceIcon />}
                {pinned && <Pin size={12} className="shrink-0 text-qn-dim" aria-label={t('已置顶')} />}
                {sortProps && (
                  <span className="hidden shrink-0 text-qn-muted group-hover/thread-row:block group-has-focus-visible/thread-row:block group-has-[>button[data-state$=-open]]/thread-row:block">
                    <GripVertical size={14} aria-hidden />
                  </span>
                )}
              </button>
            </Tip>
            {showGit && projectCwd && <PullBadge targetId={targetId} cwd={projectCwd} place="thread" running={isActiveThread(status)} />}
            {sideActivity && (
              <span data-sort-actions className="flex shrink-0" onClick={(e) => e.stopPropagation()}>
                <IconButton
                  label={sideActivity === 'running' ? t('侧聊运行中，点击展开') : t('侧聊等待中，点击展开')}
                  size="sm"
                  className={cn('w-auto gap-1 px-1 hover:bg-qn-nav-selected', sideActivity === 'running' && !sideSpinner && 'text-qn-accent')}
                  onClick={() => void openSide()}
                >
                  {sideSpinner && <LoadingIcon />}
                  <PanelRightOpen size={14} aria-hidden />
                </IconButton>
              </span>
            )}
            <span data-sort-actions className="hidden shrink-0 items-center gap-0.5 group-hover/thread-row:flex group-has-focus-visible/thread-row:flex group-has-[>button[data-state$=-open]]/thread-row:flex" onClick={(e) => e.stopPropagation()}>
              <IconButton
                label={pinned ? t('取消置顶') : t('置顶')}
                className="h-6 w-6"
                onClick={() => setPinned(targetId, key, !pinned)}
              >
                {pinned ? <PinOff size={14} /> : <Pin size={14} />}
              </IconButton>
              {terminalLink && (
                <IconButton label={t('仅关闭终端')} disabled={opening || endingTerminal} className="h-6 w-6" onClick={requestEndTerminal}>
                  <SquareX size={14} />
                </IconButton>
              )}
              <IconButton label={t('归档')} disabled={opening} size="sm" className="enabled:hover:bg-qn-archive-active enabled:hover:text-qn-archive-text" onClick={archive}>
                <Archive size={14} />
              </IconButton>
            </span>
            {trailingUnsent && <UnsentMark className={HIDE_ON_ROW_ACTIONS} />}
            {forked && (
              <span role="img" className={cn('flex shrink-0 text-qn-muted', HIDE_ON_ROW_ACTIONS)} aria-label={t('聊天分支')}>
                <GitBranch size={12} aria-hidden />
              </span>
            )}
            {(terminalLink || ranInTerminal) && (
              <span className={cn('flex shrink-0', HIDE_ON_ROW_ACTIONS)}>
                {terminalLink ? (
                  // CLI 仍在运行：用状态绿标明存活，点击转到终端。
                  <span role="img" className="flex text-qn-ok" aria-label={t('正在终端中运行')} data-qn-tip={t('正在终端中运行，点击转到终端')}>
                    <SquareTerminal size={12} aria-hidden />
                  </span>
                ) : (
                  // CLI 已退出（含空闲休眠）：灰色图标表示会话来自终端，点击只在对话中阅读记录。
                  <span role="img" className="flex text-qn-muted"
                    aria-label={terminalHibernated ? t('已休眠') : t('终端对话，CLI 已退出')}
                    data-qn-tip={!chatEnabled ? t('CLI 已退出，点击在终端中续接') : terminalHibernated ? t('终端已休眠，点击查看') : t('CLI 已退出，点击只读查看记录')}>
                    <SquareTerminal size={12} aria-hidden />
                  </span>
                )}
              </span>
            )}
            {/* 终端、分支标记只在有时出现，排在时间之前；时间紧挨 Agent 图标，各行右对齐成列。 */}
            {thread.updatedAt > 0 && (
              <span className={cn(rowTimeClass(Boolean(trailingUnsent || forked || terminalLink || ranInTerminal)), current ? 'text-qn-muted' : 'text-qn-dim')} aria-hidden="true">
                <RelativeTime at={thread.updatedAt} />
              </span>
            )}
            {showAgent && <AgentIcon agent={thread.agent} size={12} className={ROW_AGENT_CLASS} />}
          </div>
        </ContextMenu.Trigger>
        <ContextMenuContent className="min-w-52" onKeyDown={onMenuKeyDown}>
          <ShortcutItem icon={<Pencil size={14} />} hint="R" onSelect={beginRename}>
            {t('重命名')}
          </ShortcutItem>
          <ShortcutItem
            icon={pinned ? <PinOff size={14} /> : <Pin size={14} />}
            hint="P"
            onSelect={() => setPinned(targetId, key, !pinned)}
          >
            {pinned ? t('取消置顶') : t('置顶')}
          </ShortcutItem>
          <ShortcutItem
            icon={unread ? <Eye size={14} /> : <EyeOff size={14} />}
            hint="U"
            disabled={current}
            onSelect={() => markThreadUnread(targetId, thread.agent, thread.id, !unread)}
          >
            {unread ? t('标记为已读') : t('标记为未读')}
          </ShortcutItem>
          {laterEnabled && tools && <ContextMenuItem icon={<Clock size={14} />} disabled={!at && (awaitingResponse || status === 'failed')}
            onSelect={() => setPickingLater(true)}>{t('稍后处理')}{at ? ' · ' + new Date(at).toLocaleString() : ''}</ContextMenuItem>}
          <ContextMenuSeparator />
          <ShortcutItem
            icon={<GitBranch size={14} />}
            hint="X"
            disabled={!capabilities.fork}
            onSelect={branch}
          >
            {branchInTerminal ? t('在终端中创建分支') : t('创建聊天分支')}
          </ShortcutItem>
          <ShortcutItem
            icon={<SquareTerminal size={14} />}
            disabled={!capabilities.terminalMode}
            onSelect={() => {
              onActivate()
              if (terminalLink) selectThread()
              else resumeInTerminal()
            }}
          >
            {terminalLink ? t('转到终端') : t('在终端中继续')}
          </ShortcutItem>
          {terminalLink && (
            <ShortcutItem
              icon={<SquareX size={14} />}
              disabled={opening || endingTerminal}
              onSelect={requestEndTerminal}
            >
              {t('仅关闭终端')}
            </ShortcutItem>
          )}
          {/* 迁移要读到完整的一轮，运行中或等待回应时先停用。 */}
          <ShortcutItem icon={<ArrowRightLeft size={14} />} disabled={running || opening} onSelect={migrate}>
            {t('迁移到其他主机…')}
          </ShortcutItem>
          <ContextMenu.Sub>
            <ContextMenu.SubTrigger className={cn(menuItemClass, 'text-qn-text')}>
              <MenuItemContent icon={<Copy size={14} />}>{t('复制')}</MenuItemContent>
              <ChevronRight size={14} className="shrink-0 text-qn-dim" />
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent sideOffset={6} className={cn(floatSurface, 'min-w-44 p-1')}>
                <ShortcutItem icon={<Copy size={14} />} onSelect={() => void copyText(thread.title)}>
                  {t('复制标题')}
                </ShortcutItem>
                <ShortcutItem icon={<Copy size={14} />} onSelect={() => void copyText(thread.id)}>
                  {t('复制对话 ID')}
                </ShortcutItem>
                {thread.agent === 'codex' && (
                  <ShortcutItem icon={<Copy size={14} />} disabled={!thread.storagePath} onSelect={() => void copyText(thread.storagePath ?? '')}>
                    {t('复制对话存储路径')}
                  </ShortcutItem>
                )}
                {thread.agent === 'claude' && capabilities.sessionStoragePath && (
                  <ShortcutItem icon={<Copy size={14} />} disabled={copyingPath} onSelect={() => void copyClaudePath()}>
                    {t('复制对话存储路径')}
                  </ShortcutItem>
                )}
                <ShortcutItem icon={<Copy size={14} />} onSelect={() => void copyText(resumeCommand)}>
                  {t('复制 CLI 续聊命令')}
                </ShortcutItem>
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>
          <ContextMenuSeparator />
          <ShortcutItem icon={<Archive size={14} />} hint="A" disabled={opening} className="qn-archive-menu-item" onSelect={archive}>
            {t('归档')}
          </ShortcutItem>
          <ShortcutItem
            icon={<Trash2 size={14} />}
            danger
            disabled={!canDelete || deleting || opening || endingTerminal}
            hint={capabilities.sdkChat && !chatEnabled ? <span>{t('仅 SDK 模式可用')}</span> : undefined}
            onSelect={() => setConfirmDelete(true)}
          >
            {t('永久删除')}
          </ShortcutItem>
        </ContextMenuContent>
      </ContextMenu.Root>

      {pickingLater && <Modal title={t('稍后处理')} width="max-w-sm" onClose={() => setPickingLater(false)}>
        <LaterPicker at={at} presets={laterPresets} onSave={async (time) => {
          const value = await threadRequest('server.req', { targetId, method: 'thread.later.set',
            params: { agent: thread.agent, threadId: thread.id, at: time } })
          threadTools.update(scope, value)
          setPickingLater(false)
        }} />
      </Modal>}
      {confirmArchive && (
        <Modal title={t('归档对话')} onClose={() => setConfirmArchive(false)} width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmArchive(false)}>{t('取消')}</button>
              <button type="button" className="qn-button qn-archive-action" onClick={() => {
                setConfirmArchive(false)
                archiveNow(true)
              }}>{t('归档')}</button>
            </div>
          )}>
          <p className="text-qn-muted">
            {terminalLink
              ? t('归档会关闭终端并中断 {agent} 当前的工作。对话可在已归档对话中恢复。', { agent: agentLabel(thread.agent) })
              : thread.agent === 'codex'
              ? t('归档会结束 Codex 正在执行的工作。对话可在已归档对话中恢复。')
              : awaitingResponse
                ? t('归档后，{agent} 仍会等待你的回应。可从已归档对话中恢复后处理。', { agent: agentLabel(thread.agent) })
                : t('归档后，{agent} 会继续执行当前工作。对话可在已归档对话中恢复。', { agent: agentLabel(thread.agent) })}
          </p>
        </Modal>
      )}

      {confirmDelete && (
        <Modal
          title={t('永久删除对话？')}
          description={t('「{title}」及其全部记录将从 {agent} 中删除，无法恢复。', { title: deleteTitleSuffix ? `${thread.title} ${deleteTitleSuffix}` : thread.title, agent: agentLabel(thread.agent) })}
          onClose={() => { if (!deleting) setConfirmDelete(false) }}
          width="max-w-md"
          footer={
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="qn-button-subtle"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                {t('取消')}
              </button>
              <button
                type="button"
                disabled={!canDelete || deleting}
                className="qn-button qn-button-danger"
                onClick={() => void remove()}
              >
                {deleting ? t('删除中…') : t('永久删除')}
              </button>
            </div>
          }
        >
          <p className="text-qn-muted">{terminalLink
            ? t('永久删除会先关闭关联终端并中断当前工作。其他终端不受影响。')
            : running
              ? t('永久删除会结束当前工作。如需保留对话记录，可以改用「归档」。')
              : t('如只是不想在列表里看到它，可以改用「归档」。')}</p>
        </Modal>
      )}
      {confirmEndTerminal && (
        <Modal title={t('关闭终端？')} onClose={() => setConfirmEndTerminal(false)} width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmEndTerminal(false)}>{t('取消')}</button>
              <button type="button" className="qn-button qn-button-danger"
                onClick={() => {
                  setConfirmEndTerminal(false)
                  void endTerminal()
                }}>{t('关闭')}</button>
            </div>
          )}>
          <p className="text-qn-muted">{t('「{name}」中的 Agent 正在工作，关闭终端会中断它。对话记录会保留，之后可以只读查看或续接。', { name: thread.title })}</p>
        </Modal>
      )}
    </>
  )
})
