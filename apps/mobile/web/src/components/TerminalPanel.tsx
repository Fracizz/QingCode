import { PreviewButton, PreviewScope } from './WebPreview'
import { joinDraftQuotes, splitDraftQuotes, loadTerminalDraft, saveTerminalDraft, AGENT_CAPABILITIES, isTerminalEngaged, isTerminalRunning, t, newTerminalConversation, preferredTerminalView, terminalForkRequest, terminalSessionId, terminalStatusLabel, terminalThreadStatus, terminalThreadKey, terminalThreadLinks } from '@qn/codex-client'
import { Check, ChevronDown, CircleCheck, CircleDotDashed, Ellipsis, MessageCirclePlus, MessagesSquare, Plus, Square, SquareCheck, Terminal as TerminalIcon } from 'lucide-react'
import type { TermAgentInfo, TermAgentStatus, TermExitInfo, TermInfo, TermOpenResult } from '@qn/protocol'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { publishProjectTerminals, terminalListParams, useMarkTerminalSeen, useSeenTerminals } from '../agentTerminals'
import { agentLabel, enabledAgents, isAgentKind, mobileTerminalView, type TerminalView } from '../agents'
import { useConnectionWarning } from '../calmWarning'
import { useHostLabel } from '../devices'
import { basename } from '../fileLinks'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { syncTerminalNotifications, useApp } from '../store'
import { backgroundTerminal, focusTerminal, openProjectTerminal, opensNewSession, useTerminalLaunch, type MobileTerminalLaunch } from '../terminalLaunch'
import { subscribeTerminalEvents } from '../terminalEvents'
import { queuedTerminalDraft, type TerminalChatDraft } from '../terminalChatDraft'
import { terminalTitles, useProjectThreadTitles } from '../terminalTitles'
import { readTerminalPreferences, saveTerminalPreferences } from '../terminalPreferences'
import type { Project } from '../types'
import { refreshTerminalWorkspace } from '../workspace'
import { ChatHeader } from './ChatSurface'
import { SearchField } from './SearchField'
import { TerminalScreen } from './TerminalScreen'
import { TerminalViewFloat, useNarrowTerminal } from './TerminalViewFloat'
import { useSwipeAction } from './useSwipeAction'
import { Button, Dialog, LaunchWait, Loading, LoadingIcon, Note } from './ui'

type TerminalError =
  | { message: string; action: 'open'; agent?: MobileTerminalLaunch; initialView?: 'chat'; seed?: TerminalChatDraft }
  | { message: string; action: 'list' | 'connect' | 'close' }

function isTermAgent(value: unknown): value is TermAgentInfo {
  return typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string'
}

/** 切换列表里的状态说明：等待审批、等待回答、出错与未看过的完成带上 CLI 自报的说明，其余只标运行中。 */
function termStatusText(item: TermInfo, finished = false): string | null {
  if (finished || item.status?.state === 'blocked' || item.status?.state === 'error') return terminalStatusLabel(item.status)
  if (!isTerminalRunning(item.status, item.busy)) return null
  return t('运行中')
}

function TerminalOption({ item, title, shell, managing, checked, selected, seen, busy, canClose, onSelect, onClose }: {
  item: TermInfo
  title: string
  shell: string
  managing: boolean
  checked: boolean
  selected: boolean
  seen: boolean
  busy: boolean
  canClose: boolean
  onSelect: () => void
  onClose: () => void
}) {
  const swipe = useSwipeAction(item.termId, onSelect, onClose)
  const running = item.alive && isTerminalRunning(item.status, item.busy)
  const waiting = running && terminalThreadStatus(item.status) === 'waiting'
  const finished = item.alive && !running && !seen && item.status?.state === 'done'
  const status = !item.alive ? null : waiting ? terminalStatusLabel(item.status) : termStatusText(item, finished)
  return (
    <div className="qn-thread-swipe qn-surface qn-terminal-option" {...swipe.rowProps}>
      <button type="button" className="qn-row qn-thread-content gap-3 px-3 py-2" disabled={busy}
        {...(managing ? { role: 'checkbox', 'aria-checked': checked } : { 'aria-pressed': selected })}
        {...swipe.contentProps}>
        {managing
          ? checked ? <SquareCheck size={18} className="shrink-0 text-qn-accent" aria-hidden />
            : <Square size={18} className="shrink-0 text-qn-muted" aria-hidden />
          : finished ? <CircleCheck size={18} className="shrink-0 text-qn-ok" aria-hidden />
          : waiting ? <CircleDotDashed size={18} className="shrink-0 text-qn-muted" aria-hidden />
          : running ? <LoadingIcon size={18} className="text-qn-accent" />
            : <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />}
        <span className="min-w-0 flex-1 text-left">
          <span className="block truncate text-sm">{title}</span>
          <span className="block truncate text-xs text-qn-muted">{shell}{!item.alive ? t(' · 已退出') : status ? ` · ${status}` : ''}</span>
        </span>
        {!managing && selected && <Check size={18} className="shrink-0 text-qn-accent" aria-hidden />}
      </button>
      {swipe.offset < 0 && <button type="button" className="qn-thread-archive qn-archive-action qn-terminal-option-close"
        aria-label={t('关闭 {name}', { name: title })} disabled={!canClose || !swipe.revealed}
        {...swipe.actionProps}>{t('关闭')}</button>}
    </div>
  )
}

/** 全屏项目终端的聊天和原始终端共用视图切换：窄屏用悬浮按钮，把顶栏让给标题；较宽时用顶栏分段。 */
export function TerminalPanel({ project, launch, opening, focus, startedAt, background = false, onClosePage, shareRequest }: {
  project: Project; launch?: MobileTerminalLaunch; opening?: Promise<TermOpenResult>; focus?: string; startedAt?: number; background?: boolean; onClosePage?: () => void
  shareRequest?: { id: number; launch?: MobileTerminalLaunch; focus?: string }
}) {
  const panel = useRef<HTMLElement>(null)
  const narrow = useNarrowTerminal()
  const desktopId = useApp((s) => s.activeId)
  const hostLabel = useHostLabel(project.targetId)
  const connected = useApp((s) => s.eventsConnected)
  const connectionWarning = useConnectionWarning()
  const targetState = useApp((s) => s.targetStates[project.targetId]?.state)
  const preferenceKey = `qn.mobile.terminals:${JSON.stringify([desktopId, project.targetId, project.id, project.path])}`
  const [preferences] = useState(() => readTerminalPreferences(preferenceKey))
  const [list, setList] = useState<TermInfo[] | null>(null)
  // undefined 表示等待显式启动的终端，null 表示项目当前没有选中的终端。
  const [termId, setTermId] = useState<string | null | undefined>(focus ?? (launch ? undefined : preferences.selectedId ?? null))
  const [names, setNames] = useState(preferences.names)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  // 手动选择与草稿跟随终端里的会话，/clear 或 /resume 后不能沿用上个会话的输入。
  const [chatViews, setChatViews] = useState<Record<string, TerminalView | 'unsupported'>>({})
  const [chatDrafts, setChatDrafts] = useState<Record<string, TerminalChatDraft>>({})
  // 排队消息移到新对话时填入并自动发送的草稿，按新终端保存；会话 ID 上报前也能显示。
  const [seedDrafts, setSeedDrafts] = useState<Record<string, TerminalChatDraft>>({})
  const [loadingList, setLoadingList] = useState(false)
  const [busy, setBusy] = useState(false)
  // busy 也用于关闭终端，这里单独记录正在新建，含普通终端。
  const [creating, setCreating] = useState(false)
  // 只跟踪本次创建的终端，接回已有空会话时沿用普通接回提示。
  const [newChatTermId, setNewChatTermId] = useState<string | null>(null)
  // 新建对话的等待从点击时算起，页面加载、创建终端和等 CLI 就绪共用一处等待。
  const [newChatSince, setNewChatSince] = useState(() => startedAt ?? Date.now())
  const launchClick = useRef(launch?.newChat ? startedAt : undefined)
  const [error, setError] = useState<TerminalError | null>(null)
  const needsTarget = error?.action === 'connect'
  const requestConnect = useApp((s) => s.requestConnect)
  const [refresh, setRefresh] = useState(0)
  const [sheet, setSheet] = useState<'switch' | 'actions' | 'rename' | 'close' | 'new' | null>(null)
  const agentSettings = useApp((s) => s.agentSettings)
  // 电脑网关支持时才可带 Agent 启动；旧电脑只能新建普通 Shell。
  const launchable = agentSettings?.agentTerminals ? enabledAgents(agentSettings, project.targetId) : []
  const pendingLaunch = useRef(launch)
  const pendingFocus = useRef(focus)
  const openRevision = useRef<{ parallel: boolean; termId?: string }>({ parallel: false })
  // 与列表并行的创建正在进行。
  const openingNew = useRef(false)
  const openingNewChat = useRef(false)
  const [search, setSearch] = useState('')
  const [name, setName] = useState('')
  // 待确认关闭的终端；从切换列表发起时取消后回到列表，保留批量勾选。
  const [closing, setClosing] = useState<string[]>([])
  const [closeReturn, setCloseReturn] = useState(false)
  const [managing, setManaging] = useState(false)
  const [picked, setPicked] = useState<string[]>([])

  useEffect(() => {
    if (!background && termId !== undefined) saveTerminalPreferences(preferenceKey, { selectedId: termId ?? undefined, names })
  }, [background, preferenceKey, termId, names])
  // 新建、关闭或读到列表后同步对话列表里的终端关联，不必等下一次轮询。
  useEffect(() => { if (!background && desktopId && list) publishProjectTerminals(desktopId, project, list) }, [background, desktopId, project, list])

  const open = useCallback(async (agent?: MobileTerminalLaunch, initialView?: 'chat', seed?: TerminalChatDraft, started?: Promise<TermOpenResult>) => {
    setError(null)
    setBusy(true)
    openingNew.current = opensNewSession(agent)
    openingNewChat.current = agent?.newChat === true
    setCreating(!agent?.from || !!agent.fork)
    if (agent?.newChat) {
      // 页面带来的新建沿用点击时刻，之后在页内新建时从这次点击算起。
      setNewChatSince(launchClick.current ?? Date.now())
      launchClick.current = undefined
    }
    try {
      const terminal = await (started ?? openProjectTerminal(desktopId, project, agent))
      if (!terminal.termId) throw new Error(t('电脑返回了无效的终端信息'))
      if (seed) setSeedDrafts((current) => ({ ...current, [terminal.termId]: seed }))
      openRevision.current = { parallel: opensNewSession(agent), termId: terminal.termId }
      if (agent?.newChat && terminal.terminalChat) setNewChatTermId(terminal.termId)
      if (initialView && terminal.terminalChat && terminal.agent?.sessionId) {
        const key = JSON.stringify([terminal.termId, terminal.agent.sessionId])
        setChatViews((current) => ({ ...current, [key]: initialView }))
      }
      setList((items) => [...(items ?? []).filter((item) => item.termId !== terminal.termId), terminal])
      setTermId(terminal.termId)
    } catch (error) {
      // 排队消息已出队，失败时保留正文，重试时再填入。
      setError({ message: friendlyError(error, t('新建项目终端失败')), action: 'open', agent, initialView, seed })
    } finally {
      openingNew.current = openingNewChat.current = false
      setCreating(false)
      setBusy(false)
    }
  }, [desktopId, project])

  useEffect(() => {
    const request = pendingLaunch.current
    if (!request || busy || (!opening && !connected)) return
    if (opensNewSession(request)) {
      if (!opening && targetState && targetState !== 'ready') return
    } else if (list === null || loadingList || error) return
    pendingLaunch.current = undefined
    void open(request, undefined, undefined, opening)
  }, [list, loadingList, busy, connected, error, open, opening, targetState])

  useEffect(() => {
    // 后台页只保留原终端的订阅，避免重新读列表时自动选中前台的终端。
    if (background || !desktopId || !connected) return
    let current = true
    const revision = openRevision.current
    setLoadingList(true)
    void projectRpc<{ terminals: TermInfo[] }>(project, 'mobile.term.list', terminalListParams(desktopId, project.targetId), desktopId).then((result) => {
      if (Array.isArray(result?.terminals)) syncTerminalNotifications(desktopId, project.targetId, result.terminals, project.id)
      // 重连时可能同时查列表和启动终端。较早的列表不能覆盖已打开的新终端。
      if (!current) return
      if (revision !== openRevision.current) {
        // 点击时已发出创建请求，列表常常已包含新终端。只在返回旧快照时补查。
        const opened = openRevision.current
        if (!opened.parallel) return
        if (!Array.isArray(result?.terminals) || !result.terminals.some((item) => item.termId === opened.termId)) {
          setRefresh((attempt) => attempt + 1)
          return
        }
      }
      if (!Array.isArray(result?.terminals)) throw new Error(t('当前电脑版本不支持手机终端，请更新电脑端。'))
      setError((current) => current?.action === 'open' ? current : null)
      const terminals = [...result.terminals].sort((a, b) => a.startedAt - b.startedAt)
      setList(terminals)
      // 从列表点开的终端可能刚被另一端关闭，不能把输入焦点交给无关的默认终端。
      if (pendingFocus.current) {
        if (!terminals.some((item) => item.termId === pendingFocus.current && item.alive)) {
          setTermId(null)
          setError({ message: t('终端已退出'), action: 'list' })
          return
        }
        setTermId(pendingFocus.current)
        pendingFocus.current = undefined
        return
      }
      const request = pendingLaunch.current
      if (request?.from && !request.fork) {
        const terminal = terminalThreadLinks(terminals).running[terminalThreadKey(request.kind, request.from)]
        if (terminal) {
          pendingLaunch.current = undefined
          setTermId(terminal.termId)
        }
        return
      }
      const defaultId = terminals.find((item) => item.alive)?.termId ?? terminals[0]?.termId ?? null
      setTermId((id) => id === undefined || terminals.some((item) => item.termId === id) ? id : defaultId)
    }).catch((error: unknown) => {
      if (!current || revision !== openRevision.current || openingNew.current) return
      // 并行的创建先失败时保留它的原因和重试入口。
      const fail = (next: TerminalError) => setError((shown) => shown?.action === 'open' ? shown : next)
      const code = errorCode(error)
      const message = friendlyError(error, t('读取终端失败'))
      if (code === 'terminal_disabled') {
        fail({ message: t('请在电脑「设置 → 远程访问」中启用项目终端，然后重试。'), action: 'list' })
      } else if (code === 'method') {
        fail({ message: t('项目主机的服务版本不支持终端。请从电脑重新连接项目主机后重试。'), action: 'list' })
      } else if (code === 'forbidden' && (error instanceof Error && error.message.includes('网关白名单') || message === t('该方法不在手机网关白名单内'))) { // i18n-ignore: 子串用于匹配旧网关的固定错误文本。
        fail({ message: t('当前电脑版本不支持手机终端，请更新电脑端。'), action: 'list' })
      } else {
        fail({ message, action: code === 'not_connected' ? 'connect' : 'list' })
      }
      setList((existing) => existing ?? [])
    }).finally(() => {
      if (current) setLoadingList(false)
    })
    return () => { current = false }
  }, [desktopId, project, connected, targetState, refresh, background])

  // 运行状态由目标 server 判定；网关只转发已接入终端的翻转，其余终端在重新读列表时更新。
  useEffect(() => {
    if (!desktopId) return
    return subscribeTerminalEvents(desktopId, (event) => {
      if (event.targetId !== project.targetId || event.projectId !== project.id) return
      if (event.name === 'term.url') {
        const { termId, url } = (event.payload ?? {}) as { termId?: string; url?: unknown }
        if (typeof url === 'string') setList((items) => items?.map((item) => item.termId === termId
          ? { ...item, urls: [...(item.urls ?? []), url].slice(-16) } : item) ?? null)
        return
      }
      if (event.name !== 'term.activity') return
      const payload = event.payload as { termId?: unknown; busy?: unknown; status?: TermAgentStatus; agent?: unknown; agentCwd?: unknown } | null
      if (typeof payload?.termId !== 'string' || typeof payload.busy !== 'boolean') return
      const id = payload.termId
      const running = payload.busy
      const { status } = payload
      const agentCwd = typeof payload.agentCwd === 'string' ? payload.agentCwd : undefined
      // 终端里换了会话（Claude 的 /clear、/resume，或电脑认领的 Codex 会话）时带上新的 agent，标题随之改关联。
      const agent = isTermAgent(payload.agent) ? payload.agent : undefined
      setList((items) => items?.map((item) => {
        if (item.termId !== id) return item
        const { status: _status, ...rest } = item
        return { ...rest, busy: running, ...(agentCwd ? { agentCwd } : {}), ...(status ? { status } : {}), ...(agent ? { agent } : {}) }
      }) ?? null)
      // 在终端里直接提交也会触发 Hook。首条消息可能还没写入，CLI 也会在首轮中生成正式标题，结束时再读一次。
      if (!running || status?.source === 'hook') refreshTitle.current(id, running, agent)
    })
  }, [desktopId, project.targetId, project.id])

  const creatingChat = openingNewChat.current || !!pendingLaunch.current?.newChat
  const creatingFork = !creatingChat && (openingNew.current || pendingLaunch.current?.fork === true)
  const finishChatStartup = useCallback(() => setNewChatTermId(null), [])

  const selectedIndex = list?.findIndex((item) => item.termId === termId) ?? -1
  // 页内切换、默认选中和按会话续接也可能命中后台终端。先恢复原页，避免第二个订阅。
  const restore = useTerminalLaunch((state) => !background && !!onClosePage && !!desktopId && !!termId &&
    !!backgroundTerminal(state.background, desktopId, project, termId))
  useLayoutEffect(() => {
    if (restore && desktopId && termId) focusTerminal(desktopId, project, termId)
  }, [restore, desktopId, project, termId])
  const selected = restore ? undefined : list?.[selectedIndex]
  const selectedAgent = selected?.agent
  const seenTerminals = useSeenTerminals(desktopId, project.targetId, project.id)
  useMarkTerminalSeen(desktopId, project.targetId, project.id, background ? undefined : selected?.termId, !background && selected?.status?.state === 'done')
  const chatSessionId = selected?.terminalChat && selectedAgent?.sessionId
    && isAgentKind(selectedAgent.kind) && AGENT_CAPABILITIES[selectedAgent.kind].terminalChat ? selectedAgent.sessionId : undefined
  const chatKey = chatSessionId && selected ? JSON.stringify([selected.termId, chatSessionId]) : undefined
  const scope = chatKey && preferenceKey + ':' + selected?.startedAt + ':' + chatKey
  const restored = useMemo(() => {
    const saved = scope && loadTerminalDraft(scope)
    if (!saved) return
    const images = saved.files.map(({ name, path }) => ({ path, name: name || basename(path) }))
    const { quotes, body } = splitDraftQuotes(saved.text, [])
    // 只恢复可以无损还原的引用，手写的特殊格式保留原文。
    if (!quotes.length || joinDraftQuotes(quotes, body, []) !== saved.text) return { text: saved.text, images }
    return { text: body, annotations: quotes.map((item, index) => ({ ...item, id: String(index) })), images }
  }, [scope])
  const seedDraft = selected && seedDrafts[selected.termId]
  const activeDraft: TerminalChatDraft | undefined = chatKey ? chatDrafts[chatKey] ?? seedDraft ?? restored : undefined
  useEffect(() => {
    if (!scope || !activeDraft) return
    saveTerminalDraft(scope, {
      text: joinDraftQuotes(activeDraft.annotations ?? [], activeDraft.text, []),
      files: activeDraft.images.map(({ name, path }) => ({ name, path })),
    })
  }, [scope, activeDraft])
  const preferredView = selectedAgent
    ? preferredTerminalView(selectedAgent.kind, mobileTerminalView(agentSettings, project.targetId, selectedAgent.kind))
    : 'terminal'
  const chatView = chatKey ? chatViews[chatKey] ?? (preferredView === 'chat' ? 'chat' : 'terminal') : 'terminal'
  const showChat = chatView === 'chat'
  // 从点击到聊天可以输入只显示一处等待：创建终端时，以及聊天里等 CLI 画出输入框时都盖着，下面照常挂载和接回。
  const chatStarting = !!selected && newChatTermId === selected.termId && !!chatKey && !!chatSessionId && chatView !== 'unsupported'
  const waitingForNewChat = connected && !error && targetState !== 'error' && (creatingChat || chatStarting)
  const chooseView = (view: TerminalView | 'unsupported') => {
    if (chatKey) setChatViews((current) => ({ ...current, [chatKey]: view }))
  }
  // 默认名称与电脑终端标签一致（会话标题或「Shell 名 序号」）；手机上的重命名仍然优先。
  const threadTitles = useProjectThreadTitles(project)
  const titles = useMemo(() => terminalTitles(list ?? [], threadTitles), [list, threadTitles])
  const projectSelected = useApp((s) => s.selectedTargetId === project.targetId && s.selectedProjectId === project.id)
  // 事件回调里读最新的列表与会话标题，订阅本身不随它们重建。
  const refreshTitle = useRef<(termId: string, running: boolean, agent?: TermAgentInfo) => void>(() => {})
  refreshTitle.current = (id, running, changed) => {
    const item = list?.find((entry) => entry.termId === id)
    const agent = changed ?? item?.agent
    const sessionId = agent ? terminalSessionId({ agent }) : undefined
    if (!agent || !desktopId) return
    if (running && sessionId && threadTitles.some((thread) => thread.agent === agent.kind && thread.id === sessionId
      && thread.title.trim() && thread.title !== t('未命名对话'))) return
    if (projectSelected) void useApp.getState().refreshThreads({ skipFailed: true })
    else if (item?.terminalChat && sessionId) void refreshTerminalWorkspace(desktopId, project, agent.kind)
  }
  const label = (item: TermInfo, index: number) => names[item.termId] || (titles[item.termId] ?? t('终端 {index}', { index: index + 1 }))
  const needle = search.trim().toLocaleLowerCase()
  const visibleTerms = (list ?? []).flatMap((item, index) => {
    const title = label(item, index)
    const shell = item.agent ? t('Agent 终端，可在电脑与手机间接管') : item.shell.split(/[\\/]/).at(-1) ?? item.shell
    return !needle || `${title} ${shell}`.toLocaleLowerCase().includes(needle) ? [{ item, title, shell }] : []
  })
  const canOpen = connected && !busy && !loadingList && list !== null && (!error || error.action === 'open' || error.action === 'close')

  // 新建面板打开后仍可能断线、重连或重读列表。此时选项不可点，在面板里说明原因，恢复后自动可点。
  const openBlocked = canOpen ? null : !connected ? t('连接已中断，恢复后即可新建。')
    : busy || loadingList || list === null ? t('正在刷新终端列表…') : null

  const fork = selected && canOpen && (!targetState || targetState === 'ready') && agentSettings?.terminalEnabled !== false
    ? terminalForkRequest(selectedAgent, launchable, label(selected, selectedIndex)) : undefined
  const onFork = fork ? () => void open(fork) : undefined

  const onExit = useCallback((id: string, exit: TermExitInfo) => {
    setList((items) => items?.map((item) => item.termId === id && item.alive ? { ...item, alive: false, busy: false, exit } : item) ?? null)
  }, [])

  /** 左滑后点按直接关闭该行，批量和终端操作菜单仍使用确认框。 */
  const terminate = async (swipedId?: string) => {
    const ids = swipedId ? [swipedId] : closing
    if (!ids.length || busy || !connected) return
    setError(null)
    setBusy(true)
    try {
      const results = await Promise.allSettled(ids.map((id) => projectRpc(project, 'mobile.term.close', { termId: id }, desktopId)))
      const closed = new Set(ids.filter((_, index) => results[index]?.status === 'fulfilled'))
      const failed = ids.filter((id) => !closed.has(id))
      const remaining = (list ?? []).filter((item) => !closed.has(item.termId))
      setList((current) => current?.filter((item) => !closed.has(item.termId)) ?? null)
      if (termId && closed.has(termId)) setTermId(remaining.find((item) => item.alive)?.termId ?? remaining[0]?.termId ?? null)
      setNames((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !closed.has(id))))
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !closed.has(id))))
      const keepChat = ([key]: [string, unknown]) => !closed.has(JSON.parse(key)[0])
      setChatDrafts((current) => Object.fromEntries(Object.entries(current).filter(keepChat)))
      setChatViews((current) => Object.fromEntries(Object.entries(current).filter(keepChat)))
      setPicked((current) => current.filter((id) => !closed.has(id)))
      if (failed.length) {
        const reason = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')?.reason
        if (!swipedId) setClosing(failed)
        setError({ message: friendlyError(reason, t('关闭终端失败')), action: 'close' })
        return
      }
      if (swipedId) {
        if (remaining.length <= 1) setSearch('')
        if (!remaining.length) setSheet(null)
        return
      }
      setClosing([])
      setManaging(false)
      setSheet(closeReturn && ids.length === 1 && remaining.length > 1 ? 'switch' : null)
    } finally {
      setBusy(false)
    }
  }

  function requestClose(ids: string[], fromList: boolean) {
    if (!ids.length || busy) return
    if (error?.action === 'close') setError(null)
    setClosing(ids)
    setCloseReturn(fromList)
    setSheet('close')
  }

  function openSwitch() {
    setSearch('')
    setManaging(false)
    setPicked([])
    setSheet('switch')
    setRefresh((attempt) => attempt + 1)
  }

  const retry = () => {
    if (!connected || busy) return
    switch (error?.action) {
      case 'open':
        if (error.agent?.from && !error.agent.fork) {
          // 首次请求可能已开启终端。重试时先查列表，避免同一会话再启动一次。
          pendingLaunch.current = error.agent
          setRefresh((attempt) => attempt + 1)
          return
        }
        void open(error.agent, error.initialView, error.seed)
        return
      case 'list':
        setRefresh((attempt) => attempt + 1)
        return
      case 'connect':
        requestConnect(project.targetId)
    }
  }

  function saveName() {
    if (!selected || !name.trim()) return
    setNames((current) => ({ ...current, [selected.termId]: name.trim() }))
    setSheet(null)
  }

  function dismissClose() {
    if (busy) return
    setSheet(closeReturn && (list?.length ?? 0) > 0 ? 'switch' : null)
    setClosing([])
    if (error?.action === 'close') setError(null)
  }

  const closingTerms = (list ?? []).flatMap((item, index) => closing.includes(item.termId) ? [{ item, title: label(item, index) }] : [])
  const closingRunning = closingTerms.filter(({ item }) => item.alive && isTerminalEngaged(item.status, item.busy)).length
  const visibleIds = visibleTerms.map(({ item }) => item.termId)
  const allPicked = visibleIds.length > 0 && visibleIds.every((id) => picked.includes(id))
  const newTerminal = () => { if (launchable.length) setSheet('new'); else void open() }
  const canSwitchView = !!chatKey && chatView !== 'unsupported'
  const viewSwitch = canSwitchView && !narrow
    ? <div className="qn-terminal-views" role="group" aria-label={t('终端视图')}>
      <Button variant="ghost" aria-pressed={showChat} onClick={() => chooseView('chat')}>
        <MessagesSquare size={15} aria-hidden />{t('聊天')}
      </Button>
      <Button variant="ghost" aria-pressed={!showChat} onClick={() => chooseView('terminal')}>
        <TerminalIcon size={15} aria-hidden />{t('终端')}
      </Button>
    </div>
    : undefined
  const chatHeader = showChat && selected && <ChatHeader title={label(selected, selectedIndex)} project={project.name} host={hostLabel}
    agent={agentLabel('claude')} status={termStatusText(selected)}
    switchSession={{ label: t('切换终端'), open: sheet === 'switch', disabled: busy, onClick: openSwitch }}
    viewSwitch={viewSwitch}
    actions={<>
      <PreviewButton />
      <Button variant="ghost" className="qn-header-icon size-[44px] shrink-0 min-[461px]:w-[50px]" aria-label={t('新建终端')}
        disabled={!canOpen} onClick={newTerminal}><MessageCirclePlus aria-hidden /></Button>
      <Button variant="ghost" className="qn-header-icon size-[44px] shrink-0 min-[461px]:w-[50px]" aria-label={t('终端操作')}
        aria-haspopup="dialog" aria-expanded={sheet === 'actions'} onClick={() => setSheet('actions')}><Ellipsis aria-hidden /></Button>
    </>} />

  return (
    <PreviewScope project={background ? undefined : project} urls={selected?.urls}>
    <section ref={panel} className="qn-terminal-panel" data-chat={showChat ? '' : undefined}>
      {!showChat && <div className="qn-terminal-toolbar" role="group" aria-label={t('项目终端')}>
        {selected
          ? <Button variant="ghost" className="qn-terminal-picker" aria-label={t('切换终端')} aria-haspopup="dialog" aria-expanded={sheet === 'switch'}
            disabled={busy} onClick={openSwitch}>
            {/* 宽屏左上角显示终端图标：运行状态已在切换列表里标出，这里不再转圈，避免顶栏一直闪动。 */}
            <TerminalIcon size={16} strokeWidth={1.75} aria-hidden />
            <span className="qn-terminal-picker-label">
              <span className="truncate">{label(selected, selectedIndex)}{!selected.alive && t(' · 已退出')}</span>
              <span className="qn-terminal-picker-project">{project.name}</span>
            </span>
            <ChevronDown size={14} aria-hidden />
          </Button>
          : <h2 className="qn-title min-w-0 flex-1 truncate">{t('终端 · {name}', { name: project.name })}</h2>}
        {viewSwitch}
        <div className="qn-terminal-actions">
          <PreviewButton />
          <Button variant="ghost" className="qn-header-icon" aria-label={t('新建终端')} disabled={!canOpen}
            onClick={newTerminal}><Plus size={20} aria-hidden /></Button>
          {selected && <Button variant="ghost" className="qn-header-icon" aria-label={t('终端操作')}
            aria-haspopup="dialog" aria-expanded={sheet === 'actions'} onClick={() => setSheet('actions')}><Ellipsis size={20} aria-hidden /></Button>}
        </div>
      </div>}
      {sheet === 'switch' && selected && <Dialog title={t('切换终端')} onClose={() => {
        setSheet(null)
        if (error?.action === 'close') setError(null)
      }}>
        <div className="grid grid-cols-1 gap-2">
          {(list?.length ?? 0) > 1 && <SearchField label={t('搜索终端会话')} query={search} onChange={setSearch} />}
          <div className="qn-terminal-manage-head">
            <span className="text-xs text-qn-muted">{managing ? t('已选 {count} 个', { count: picked.length }) : t('共 {count} 个终端', { count: list?.length ?? 0 })}</span>
            <Button variant="ghost" className="qn-terminal-manage" disabled={busy}
              onClick={() => { setManaging((value) => !value); setPicked([]) }}>{managing ? t('完成') : t('管理')}</Button>
          </div>
          {error?.action === 'close' && <Note message={error.message} tone="error" />}
          {visibleTerms.map(({ item, title, shell }) => (
            <TerminalOption key={item.termId} item={item} title={title} shell={shell} selected={item.termId === termId}
              seen={item.termId === termId || seenTerminals?.[item.termId] === true}
              managing={managing} checked={picked.includes(item.termId)} busy={busy} canClose={connected && !busy && !loadingList}
              onSelect={() => {
                if (managing) setPicked((current) => current.includes(item.termId)
                  ? current.filter((id) => id !== item.termId) : [...current, item.termId])
                else { setTermId(item.termId); setSheet(null) }
              }}
              onClose={() => void terminate(item.termId)} />
          ))}
          {!visibleTerms.length && <p role="status" className="text-sm text-qn-muted">{t('无匹配')}</p>}
          {managing
            ? <div className="qn-terminal-manage-bar">
              <Button disabled={busy || !visibleIds.length}
                onClick={() => setPicked(allPicked ? [] : visibleIds)}>{allPicked ? t('取消全选') : t('全选')}</Button>
              <Button variant="danger" disabled={busy || !connected || !picked.length}
                onClick={() => requestClose(picked, true)}>{t('关闭所选（{count}）', { count: picked.length })}</Button>
            </div>
            : (list?.length ?? 0) > 1 && <Button variant="danger" className="qn-terminal-close-all" disabled={busy || !connected}
              onClick={() => requestClose((list ?? []).map((item) => item.termId), true)}>{t('全部关闭')}</Button>}
        </div>
      </Dialog>}
      {sheet === 'new' && <Dialog title={t('新建终端')} onClose={() => setSheet(null)}>
        {openBlocked
          ? <p className="mb-2 flex items-center gap-2 text-sm text-qn-muted" role="status"><LoadingIcon size={16} />{openBlocked}</p>
          : !canOpen && error && <Note message={error.message} tone="error" actionLabel={needsTarget ? t('连接目标') : t('重试')} onAction={retry} />}
        <div className="qn-list-group">
          <button type="button" className="qn-row qn-list-row w-full text-left" disabled={!canOpen} onClick={() => { setSheet(null); void open() }}>
            <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
            <span className="qn-row-copy"><span className="qn-list-primary">{t('普通终端')}</span></span>
          </button>
          {launchable.map((agent) => (
            <button key={agent} type="button" className="qn-row qn-list-row w-full text-left" disabled={!canOpen}
              onClick={() => { setSheet(null); void open({ kind: agent }) }}>
              <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
              <span className="qn-row-copy">
                <span className="qn-list-primary">{t('在终端中启动 {agent}', { agent: agentLabel(agent) })}</span>
                <span className="qn-subtitle block">{t('运行电脑目标上的官方程序，输入与审批都在终端里完成')}</span>
              </span>
            </button>
          ))}
        </div>
      </Dialog>}
      {sheet === 'rename' && selected && <Dialog title={t('重命名终端')} onClose={() => setSheet(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); saveName() }}>
          <input className="qn-input" aria-label={t('终端名称')} value={name} maxLength={60} onChange={(event) => setName(event.target.value)} />
          <p className="text-xs text-qn-muted">{t('终端名称只保存在此手机。')}</p>
          <Button variant="primary" type="submit" disabled={!name.trim()}>{t('保存')}</Button>
        </form>
      </Dialog>}
      {sheet === 'close' && closingTerms.length > 0 && <Dialog title={closingTerms.length > 1 ? t('关闭 {count} 个终端', { count: closingTerms.length }) : t('关闭终端')} onClose={dismissClose}>
        <p className="mb-2 text-sm text-qn-muted">{closingTerms.length > 1
          ? t('将终止以下终端，未保存的输入会丢失。')
          : t('关闭会终止「{name}」。', { name: closingTerms[0]!.title })}</p>
        {closingTerms.length > 1 && <ul className="qn-terminal-close-list">
          {closingTerms.map(({ item, title }) => <li key={item.termId} className="truncate">{title}</li>)}
        </ul>}
        {closingRunning > 0 && <Note message={closingTerms.length > 1
          ? t('其中 {count} 个仍在运行，关闭会中断当前任务。', { count: closingRunning })
          : t('该终端仍在运行，关闭会中断当前任务。')} tone="warn" />}
        {error?.action === 'close' && <Note message={error.message} tone="error" />}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} onClick={dismissClose}>{t('取消')}</Button>
          <Button variant="danger" disabled={busy || !connected} onClick={() => void terminate()}>{busy ? t('正在关闭…') : t('关闭')}</Button>
        </div>
      </Dialog>}
      {error && !((sheet === 'close' || sheet === 'switch') && error.action === 'close') && <Note message={error.message} tone="error" actionLabel={needsTarget ? t('连接目标') : t('重试')} onAction={retry} />}
      {!creatingChat && !creatingFork && list === null && connected && !error && <Loading text={t('正在读取可接回的项目终端…')} />}
      {!creatingChat && (list !== null || creatingFork) && !selected && (busy || (termId === undefined && connected && !error)) && <Loading text={t('正在新建终端…')} />}
      {/* 页内新建时原终端仍在显示，提示悬浮在上面：占用布局会让原终端跟着调整尺寸并重绘。 */}
      {!creatingChat && selected && creating && <div className="qn-terminal-creating" role="status">
        <span className="qn-toast"><LoadingIcon size={16} />{t('正在新建终端…')}</span>
      </div>}
      {!connected && connectionWarning && <Note message={connectionWarning} tone="warn" />}
      {list?.length === 0 && termId !== undefined && !error && !busy && <div className="grid justify-items-center gap-3 py-5">
        <p className="text-center text-sm text-qn-muted">{t('该项目还没有手机终端。')}</p>
        <Button variant="primary" className="min-h-[44px] rounded-full" disabled={!canOpen}
          onClick={() => launchable.length ? setSheet('new') : void open()}><Plus size={18} aria-hidden />{t('新建终端')}</Button>
      </div>}
      {desktopId && selected && <TerminalScreen key={`${desktopId}:${selected.termId}`} desktopId={desktopId} project={project} info={selected}
        shareRequestId={!background && shareRequest && selected.alive && selected.agent &&
          (shareRequest.focus === selected.termId || (shareRequest.launch?.kind === selected.agent.kind &&
            (!shareRequest.launch.from || shareRequest.launch.from === selected.agent.sessionId))) ? shareRequest.id : undefined}
        chatHeader={chatHeader} onClosePage={onClosePage}
        menu={sheet === 'actions'} busy={busy} onFork={onFork} onCloseMenu={() => setSheet(null)} onCloseTerminal={() => requestClose([selected.termId], false)}
        onRename={() => { setName(label(selected, selectedIndex)); setSheet('rename') }} onExit={onExit} draft={drafts[selected.termId] ?? ''}
        setDraft={(update) => setDrafts((current) => ({ ...current, [selected.termId]: typeof update === 'function' ? update(current[selected.termId] ?? '') : update }))}
        chat={chatKey && chatSessionId && chatView !== 'unsupported' ? {
          sessionId: chatSessionId, visible: showChat, draft: activeDraft,
          setDraft: (update) => setChatDrafts((current) => ({ ...current, [chatKey]: update(current[chatKey] ?? seedDraft ?? restored ?? { text: '', images: [] }) })),
          onTerminal: () => chooseView('terminal'), onUnsupported: () => chooseView('unsupported'),
          onContinueInNewChat: fork ? (forkAt) => void open(forkAt ? { ...fork, forkAt } : fork, 'chat') : undefined,
          queueNewChat: {
            start: canOpen && selectedAgent && launchable.includes(selectedAgent.kind)
              ? (item) => void open(newTerminalConversation(selectedAgent.kind, 'chat'), 'chat', queuedTerminalDraft(item)) : undefined,
            continue: fork ? (item) => void open(fork, 'chat', queuedTerminalDraft(item)) : undefined,
          },
          onStartupSettled: newChatTermId === selected.termId ? finishChatStartup : undefined,
        } : undefined} />}
      {canSwitchView && narrow && desktopId && !waitingForNewChat && <TerminalViewFloat key={chatKey} panel={panel} view={showChat ? 'chat' : 'terminal'} onChange={chooseView} />}
      {waitingForNewChat && <LaunchWait text={t('新建等待中')} since={newChatSince} onBack={onClosePage} />}
    </section>
    </PreviewScope>
  )
}
