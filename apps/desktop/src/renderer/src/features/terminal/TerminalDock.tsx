import type { TermInfo } from '@qn/protocol'
import { CircleAlert, CircleCheck, ChevronDown, Columns2, Copy, Globe, LocateFixed, Maximize2, MessageSquare, ShieldAlert, MessageSquareShare, Minimize2, Plus, Rows2, Terminal, Ungroup, X } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import { AGENT_CAPABILITIES, AGENT_LABELS, getLocale, t, translateMessage } from '@qn/codex-client'
import { AgentIcon } from '../../components/AgentIcon'
import { LoadingIcon } from '../../components/LoadingIcon'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator, Menu, MenuContent, MenuItem, MenuItemContent, MenuSeparator, MenuTrigger } from '../../components/primitives'
import { ResizeHandle } from '../../components/ResizeHandle'
import { TargetStatusItems } from '../../components/TargetStatusItems'
import { EmptyState, ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { BackendCallError, call } from '../../lib/backend'
import { openBrowserPreviewLink } from '../../lib/browserPreview'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { MOTION_MEDIUM, playEnter } from '../../lib/motion'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useUi } from '../../store/ui'
import { DispatchButton } from '../delegation/DelegationDialogs'
import { useDelegation } from '../delegation/delegationStore'
import { WorkerTray } from '../delegation/WorkerTray'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'
import { continueTerminalInChat, terminalAgentLaunch, terminalAgents, type TerminalAgentRequest } from './agentConversation'
import { agentTerminalEntries, useAgentTerminals, useAgentTerminalSync, useAgentTerminalTitles } from './agentTerminals'
import { currentTerminalScope, DEFAULT_TERMINAL_HEIGHT, MAX_TERMINAL_HEIGHT, MIN_TERMINAL_HEIGHT, terminalScope, useTerminalDock, useTerminalDockOpen, type TerminalFocusRequest } from './dockState'
import { TerminalLaunchOverlay } from './TerminalLaunchOverlay'
import { moveTerminalTab, restoreTerminalTabs, terminalPathKey, terminalTabNumbers } from './terminalModel'
import { useTerminalShortcutBar } from './terminalShortcutBarState'
import { terminalPreviewUrl, terminalStatusLabel, terminalStatusMark, terminalUrlLabel } from './terminalStatus'
import {
  addSplitPane,
  equalizeSplitPair,
  MAX_SPLIT_PANES,
  MIN_SPLIT_FRACTION,
  normalizeSplits,
  removeSplitPane,
  resizeSplitPair,
  setSplitDirection,
  splitGroupOf,
  splitSizes,
  terminalStripUnits,
  terminalTabUnits,
  type SplitGroup,
} from './terminalSplit'

const TerminalView = lazy(() => import('./TerminalView'))
const DRAG_TYPE = 'application/x-qingcode-terminal-tab'

function TerminalTab({ visible, ...props }: {
  visible: boolean; focused: boolean; onFocusPane: () => void
  ready: boolean; targetId: string; cwd: string; info: TermInfo; actionsHost: HTMLDivElement | null
  status?: ReactNode
}) {
  const [visited, setVisited] = useState(visible)
  useEffect(() => {
    if (visible) setVisited(true)
  }, [visible])
  if (!visible && !visited) return null
  return (
    <Suspense fallback={visible && <div className="p-3"><Spinner label={t('正在加载终端…')} /></div>}>
      <TerminalView visible={visible} {...props} />
    </Suspense>
  )
}

function TerminalPanel({ targetId, cwd, scope, open, expanded }: {
  targetId: string; cwd: string; scope: string; open: boolean; expanded: boolean
}) {
  const projectScope = terminalScope(targetId, cwd)
  const ready = useTargets((state) => state.states[targetId]?.state === 'ready')
  const newRequest = useTerminalDock((state) => state.newRequest)
  const focusRequest = useTerminalDock((state) => state.focusRequest)
  const owners = useTerminalDock((state) => state.owners[targetId])
  const rememberedTab = useTerminalDock((state) => state.preferences[scope]?.activeId)
  const order = useTerminalDock((state) => state.preferences[scope]?.order)
  const [terminals, setTerminals] = useState<TermInfo[]>([])
  const { tabs, activeId } = restoreTerminalTabs(
    terminals.filter(({ termId }) => (owners?.[termId] ?? projectScope) === scope
      || (scope === projectScope && termId === rememberedTab)), cwd, rememberedTab ?? null, order,
  )
  const [loading, setLoading] = useState(ready)
  const [busy, setBusy] = useState(false)
  const [warning, setWarning] = useState<{ scope: string; message: string } | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [reload, setReload] = useState(0)
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null)
  const tabMenuId = useId()
  // Agent 正在工作时关闭会中断它，先确认；记下要关闭的终端与正在工作的标签名。
  const [confirmClose, setConfirmClose] = useState<{ termIds: string[]; label: string } | null>(null)
  const mounted = useRef(false)
  const listing = useRef(false)
  const listSucceeded = useRef(false)
  const changes = useRef(0)
  // 聚焦的终端不在列表里时已重读过一次列表的那个请求，避免反复重读。
  const focusRetried = useRef<TerminalFocusRequest | null>(null)
  // 拖动排序：被拖动的标签与当前落点（落在目标标签左侧或右侧）。
  const dragId = useRef<string | null>(null)
  const [drop, setDrop] = useState<{ termId: string; after: boolean } | null>(null)
  // 分屏布局按聊天存在本机；只按当前存在的标签显示，已关闭的终端在下次读取列表后移除。
  const savedSplits = useTerminalDock((dock) => dock.preferences[scope]?.splits)
  const splits = normalizeSplits(savedSplits, new Set(tabs.map((tab) => tab.termId)))
  const saveSplits = (next: SplitGroup[]) => useTerminalDock.getState().remember(scope, { splits: next })
  const [paneBox, setPaneBox] = useState<HTMLDivElement | null>(null)
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    if (!paneBox || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBoxSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(paneBox)
    return () => observer.disconnect()
  }, [paneBox])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!ready || !open) return
    // 收起时保留屏幕，重新展开时从目标同步其他客户端对标签的改动。
    let current = true
    const version = changes.current
    listing.current = true
    listSucceeded.current = false
    setLoading(true)
    setWarning(null)
    setUnsupported(false)
    void serverCall(targetId, 'term.list', {}).then(({ terminals }) => {
      // 同一份列表也用于侧栏标出在终端中运行的对话。
      if (!current || version !== changes.current) return
      listSucceeded.current = true
      useAgentTerminals.getState().setEntries(targetId, agentTerminalEntries(terminals))
      useAgentTerminals.getState().syncTerminals(targetId, terminals)
      const dock = useTerminalDock.getState()
      const savedLayout = dock.preferences[scope]?.splits
      if (savedLayout?.length) dock.remember(scope, { splits: normalizeSplits(savedLayout, new Set(terminals.map((item) => item.termId))) })
      setTerminals(terminals)
    }).catch((err: unknown) => {
      if (!current) return
      const olderServer = err instanceof BackendCallError && err.code === 'method'
      setUnsupported(olderServer)
      setWarning({ scope, message: olderServer ? t('此目标的 Server 版本不支持终端，请更新目标 Server 后重新连接。')
        : translateMessage(friendlyError(err, t('读取终端列表失败'))) })
    }).finally(() => {
      if (current) {
        listing.current = false
        setLoading(false)
      }
    })
    return () => {
      current = false
      listing.current = false
    }
  }, [targetId, scope, ready, open, reload])

  /** splitFrom 不为空时，新终端与该终端分屏并排。 */
  const create = useCallback(async (agent?: TerminalAgentRequest, splitFrom?: string | null, requestLaunchId?: string) => {
    setBusy(true)
    setWarning(null)
    const dock = useTerminalDock.getState()
    // Agent CLI 冷启动较慢：从这里到终端出现第一屏内容之间显示启动动效。
    const launchId = requestLaunchId ?? (agent ? dock.startLaunch({ targetId, cwd, scope, agent: agent.kind }) : undefined)
    const termId = scope === projectScope ? undefined : crypto.randomUUID()
    // 先登记归属，切换对话后并行返回的 term.list 也能正确识别新标签。
    if (termId) dock.rememberOwner(targetId, termId, scope)
    try {
      // Agent 终端只传类型、续接会话与设置里的路径，启动命令由目标 server 按官方参数拼装。
      const launch = agent ? terminalAgentLaunch(useSettings.getState().settings, targetId, agent) : undefined
      const info = await serverCall(targetId, 'term.open', { cwd, ...(termId ? { termId } : {}), ...(launch ? { agent: launch } : {}) })
      changes.current++
      if (launchId) dock.bindLaunch(launchId, info.termId)
      dock.remember(scope, { activeId: info.termId })
      // 标签加载前输出由 daemon 缓冲，避免快速切换项目时遗留订阅。
      void serverCall(targetId, 'term.detach', { termId: info.termId }).catch(() => {})
      // 先把新终端记进侧栏，不等下一次 term.list：新的终端对话立即以占位行进入对话列表。
      const agentTerminals = useAgentTerminals.getState()
      const added = agentTerminalEntries([info])
      if (added.length) agentTerminals.setEntries(targetId, [...(agentTerminals.entries[targetId] ?? []).filter((entry) => entry.termId !== info.termId), ...added])
      agentTerminals.bump()
      if (splitFrom) {
        const dock = useTerminalDock.getState()
        const current = normalizeSplits(dock.preferences[scope]?.splits)
        const next = addSplitPane(current, splitFrom, info.termId, splitGroupOf(current, splitFrom)?.direction)
        // 组已满时（其他入口并发加入）新终端作为普通标签打开。
        if (next) dock.remember(scope, { splits: next })
      }
      if (mounted.current) {
        setTerminals((previous) => [...previous.filter((tab) => tab.termId !== info.termId), info])
      }
    } catch (err) {
      dock.finishLaunch(launchId)
      if (mounted.current) setWarning({ scope, message: translateMessage(friendlyError(err, t('新建终端失败'))) })
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [targetId, cwd, scope, projectScope])

  useEffect(() => {
    if (!open || newRequest?.scope !== scope) return
    if (ready && (listing.current || loading || busy)) return
    // 先消费请求，避免同一次点击在重新运行 effect 时重复建终端。
    if (useTerminalDock.getState().newRequest !== newRequest) return
    useTerminalDock.setState({ newRequest: null })
    if (ready && !unsupported) void create(newRequest.agent, null, newRequest.launchId)
    else useTerminalDock.getState().finishLaunch(newRequest.launchId)
  }, [open, newRequest, scope, ready, loading, busy, unsupported, create])

  useEffect(() => {
    if (!open || focusRequest?.scope !== scope || listing.current || loading) return
    if (useTerminalDock.getState().focusRequest !== focusRequest) return
    const { session, termId } = focusRequest
    if (session && (busy || newRequest?.scope === scope)) return
    let found: TermInfo | undefined
    if (session) {
      const matches = terminals.filter((info) => {
        if (info.agent?.kind !== session.agent) return false
        const windows = info.backend === 'conpty'
        if (terminalPathKey(info.cwd, windows) !== terminalPathKey(cwd, windows)) return false
        const id = info.agent.sessionId ?? (info.agent.fork ? undefined : info.agent.from)
        return id === session.id || (!id && !info.agent.fork && info.termId === termId)
      })
      // 原终端退出后，同一会话可能已在别的标签续接。没有可用进程时也能重放目标仍保留的屏幕。
      found = matches.find((info) => info.alive && info.termId === termId) ?? matches.find((info) => info.alive)
        ?? matches.find((info) => info.termId === termId) ?? matches.at(-1)
      // 列表读取失败时无法判断终端已退出，保留请求让用户重试。
      if (!found && (!ready || !listSucceeded.current)) return
    } else {
      found = tabs.find((tab) => tab.termId === termId)
    }
    // 面板已开着时列表可能是旧的（如其他客户端刚新建），先重读一次再判断终端是否还在。
    if (!found && ready && focusRetried.current !== focusRequest) {
      focusRetried.current = focusRequest
      setReload((value) => value + 1)
      return
    }
    if (found) {
      focusRetried.current = null
      useTerminalDock.getState().remember(scope, { activeId: found.termId })
      useTerminalDock.setState({ focusRequest: null })
      return
    }
    const { onMissing } = focusRequest
    const finishMissing = () => {
      const dock = useTerminalDock.getState()
      if (dock.focusRequest !== focusRequest) return
      focusRetried.current = null
      useTerminalDock.setState({ focusRequest: null })
      useAgentTerminals.getState().bump()
      if (!onMissing) return
      // 收起与续接在同一次布局更新内完成，避免延后的收起清掉新的启动请求。
      dock.close(scope)
      onMissing()
    }
    if (onMissing) transitionLayout('terminal', finishMissing)
    else finishMissing()
  }, [open, focusRequest, scope, loading, tabs, ready, busy, newRequest, terminals, cwd])

  /** 终端已结束后移除标签；关闭分屏里的一块时，焦点交给同组相邻的块。 */
  const forgetTab = (termId: string) => {
    changes.current++
    const dock = useTerminalDock.getState()
    const layout = normalizeSplits(dock.preferences[scope]?.splits)
    const group = splitGroupOf(layout, termId)
    const at = group?.ids.indexOf(termId) ?? -1
    const neighbor = group ? group.ids[at - 1] ?? group.ids[at + 1] ?? null : null
    if (group) dock.remember(scope, { splits: removeSplitPane(layout, termId) })
    if (mounted.current) {
      if (activeId === termId && neighbor) useTerminalDock.getState().remember(scope, { activeId: neighbor })
      setTerminals((previous) => previous.filter((tab) => tab.termId !== termId))
    }
    useTerminalDock.getState().rememberOwner(targetId, termId)
  }
  // 侧栏对话行结束了终端：同步移除标签。
  const dropped = useTerminalDock((state) => state.dropped)
  useEffect(() => {
    if (!dropped || dropped.targetId !== targetId || !terminals.some((tab) => tab.termId === dropped.termId)) return
    forgetTab(dropped.termId)
    // forgetTab 每次渲染重建，只按信号触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped, targetId])
  const close = async (termId: string): Promise<boolean> => {
    setBusy(true)
    setWarning(null)
    try {
      await serverCall(targetId, 'term.close', { termId })
      useAgentTerminals.getState().bump()
      forgetTab(termId)
      return true
    } catch (err) {
      if (mounted.current) setWarning({ scope, message: translateMessage(friendlyError(err, t('关闭终端失败'))) })
      return false
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const disabled = !ready || busy || loading || unsupported
  const pendingLaunch = useTerminalDock((state) => state.launches.find((launch) => launch.scope === scope && !launch.termId))
  const settings = useSettings((state) => state.settings)
  const availability = useCodex((state) => state.agents[targetId])
  const launchable = terminalAgents(settings, targetId, availability)
  // 「＋」跟随设置里的「新对话默认 Agent」：可在终端启动时直接启动它，否则退回普通 shell；shell 仍在下拉菜单里。
  const defaultAgent = useCodex((state) => state.defaultAgentFor(targetId))
  const quickAgent = launchable.includes(defaultAgent) ? defaultAgent : null
  const activeTab = tabs.find((tab) => tab.termId === activeId)
  // 运行中的 Agent 终端由侧栏对话列表切换，标签栏不再逐个列出。
  const agentEntries = useAgentTerminals((state) => state.entries[targetId])
  const listed = useMemo(() => new Set((agentEntries ?? []).map((entry) => entry.termId)), [agentEntries])
  const stripUnits = terminalStripUnits(terminalTabUnits(tabs, splits), listed)
  // 当前显示的 Agent 终端不在标签栏时，标签栏开头单独显示它，标明正在看哪个对话，也保留关闭入口。
  const activeChip = activeTab && !stripUnits.some((unit) => unit.tabs.includes(activeTab)) ? activeTab : null
  // 键盘换位与批量关闭只作用于标签栏上看得见的终端，不波及侧栏里运行的对话。
  const stripTabs = [...(activeChip ? [activeChip] : []), ...stripUnits.flatMap((unit) => unit.tabs)]
  const titles = useAgentTerminalTitles(targetId)
  const agentBusy = useAgentTerminals((state) => state.busy[targetId])
  const termStatus = useAgentTerminals((state) => state.status[targetId])
  const termSeen = useAgentTerminals((state) => state.seen[targetId])
  const termUrls = useAgentTerminals((state) => state.urls[targetId])
  // 当前块最近发现的本地服务地址，一键在内置浏览器预览（SSH 目标由预览面板自动转发端口）。
  const activeUrl = activeId ? termUrls?.[activeId]?.at(-1) : undefined
  // Agent 正在工作或在等用户回应时，关闭前先确认。
  const agentEngaged = (termId: string) => agentBusy?.[termId] === true || termStatus?.[termId]?.state === 'blocked'
  const numbers = terminalTabNumbers(tabs)
  const tabLabel = (info: TermInfo) => {
    // Agent 终端显示关联会话的标题，随 CLI 里的重命名更新；会话尚未进入列表时与侧栏占位行同名（续接、分支沿用原标题，新建叫「新对话」）。
    if (info.agent) return titles[info.termId] ?? t('新对话')
    const name = info.shell.split(/[\\/]/).at(-1) || t('终端')
    return `${name} ${numbers.get(info.termId) ?? tabs.indexOf(info) + 1}`
  }
  /** 批量关闭（右键菜单）逐个结束；其中有 Agent 在工作时先统一确认一次。 */
  const closeAll = async (termIds: string[]) => {
    // 关掉的是标签栏上仅剩的终端时，面板随之收起，不留空白面板（侧栏里运行的终端对话不受影响）。
    const emptiesStrip = stripTabs.length > 0 && stripTabs.every((tab) => termIds.includes(tab.termId))
    let closedAll = true
    for (const termId of termIds) closedAll = await close(termId) && closedAll
    if (emptiesStrip && closedAll) useTerminalDock.getState().close(scope)
  }
  const requestClose = (targets: TermInfo[]) => {
    if (!targets.length) return
    const engaged = targets.filter((info) => agentEngaged(info.termId))
    const termIds = targets.map((info) => info.termId)
    if (engaged.length) setConfirmClose({ termIds, label: engaged.map(tabLabel).join('、') })
    else void closeAll(termIds)
  }
  const move = (termId: string, anchorId: string, after: boolean) => {
    const next = moveTerminalTab(tabs, termId, anchorId, after)
    if (next === tabs) return
    // 顺序按聊天保存在本机；已关闭的终端随下次排序自然移出。
    useTerminalDock.getState().remember(scope, { order: next.map((tab) => tab.termId) })
  }
  const clearDrag = () => {
    dragId.current = null
    setDrop(null)
  }
  const locateDrop = (event: DragEvent<HTMLDivElement>, termId: string) => {
    if (!dragId.current || dragId.current === termId || !event.dataTransfer.types.includes(DRAG_TYPE)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { termId, after: event.clientX >= rect.left + rect.width / 2 }
  }
  // 与主聊顶栏点标题一致：展开项目，在侧栏滚动到这个终端对话。
  const revealInSidebar = (info: TermInfo) => {
    if (!registered) return
    useProjects.getState().setExpanded(registered, true)
    useUi.getState().revealThreadList({ targetId, projectId: registered.id, threadKey: null, termId: info.termId })
  }
  const continueInChat = async (info: TermInfo) => {
    setWarning(null)
    const error = await continueTerminalInChat(targetId, cwd, info)
    if (error && mounted.current) setWarning({ scope, message: error })
  }
  const copyDelegationGuide = async (termId: string) => {
    try {
      const guide = await call('delegation.terminalGuide', { targetId, termId })
      useTargets.setState({ notice: await copyText(guide) ? t('已复制派发说明，可粘贴到此终端对话。') : t('复制失败') })
    } catch (error) {
      useTargets.setState({ notice: translateMessage(friendlyError(error, t('无法读取此终端的派发说明。'))) })
    }
  }
  const activeGroup = splitGroupOf(splits, activeId)
  // 面板展开时当前可见的终端（分屏按整组）：本轮完成的结果记为看过，侧栏与标签不再提示。
  const visibleIds = open && activeId ? (activeGroup?.ids ?? [activeId]) : []
  const visibleKey = visibleIds.join(' ')
  const visibleDone = visibleIds.some((id) => termStatus?.[id]?.state === 'done')
  useEffect(() => {
    if (visibleKey && visibleDone) useAgentTerminals.getState().markSeen(targetId, visibleKey.split(' '))
  }, [targetId, visibleKey, visibleDone])
  // 当前可见的块里有 Agent 终端时显示资源底栏；分屏按整组判断，避免切换焦点时底栏忽隐忽现。
  const showsAgent = (activeGroup?.ids ?? [activeId]).some((id) => tabs.some((tab) => tab.termId === id && tab.agent))
  // 单块显示且快捷键栏展开时，目标状态并入快捷键栏右侧，少占一行；分屏或收起快捷键栏时仍单独成行，避免随焦点在各块间跳动。
  const shortcutBarCollapsed = useTerminalShortcutBar().collapsed
  const mergeFooter = showsAgent && !activeGroup && !shortcutBarCollapsed
  // 终端按目标与工作目录划分，底栏优先显示对应项目的名称，没有登记的目录直接显示路径。
  const registered = useProjects((s) => s.projects.find((item) => item.targetId === targetId && item.path === cwd))
  const terminalCoordinator = useDelegation(({ settings }) => settings.enabled &&
    (settings.coordinators.includes(targetId) || (settings.useConnectedTargets && settings.coordinators.length === 0)))
  const footerProject = registered ?? { path: cwd, name: cwd.split(/[\/]/).filter(Boolean).at(-1) ?? cwd, targetId }
  const focusPane = (termId: string) => useTerminalDock.getState().remember(scope, { activeId: termId })
  // 面板已展开时切换标签或分屏组：新出现的终端淡入并上浮 4px，与切换会话的手感一致但更轻。
  // 展开面板、跨项目打开终端由布局转场负责，这里跳过，避免两段动画叠加；同组内移焦点不播。
  const paneNodes = useRef(new Map<string, HTMLDivElement>())
  const shownIds = useRef<string[]>([])
  useLayoutEffect(() => {
    const previous = shownIds.current
    const current = visibleKey ? visibleKey.split(' ') : []
    shownIds.current = current
    if (!previous.length || !current.length || document.documentElement.dataset.qnVt) return
    for (const id of current) {
      if (!previous.includes(id)) playEnter(paneNodes.current.get(id) ?? null, { distance: 4, scale: 1, duration: MOTION_MEDIUM, ease: '--qn-ease-out' })
    }
  }, [visibleKey])
  // 当前组各块的位置：按占比绝对定位，切换组时终端不重新挂载，xterm 与订阅保持不变。
  const paneLayout = useMemo(() => {
    const layout = new Map<string, { index: number; style: CSSProperties }>()
    if (!activeGroup) return layout
    const sizes = splitSizes(activeGroup)
    let offset = 0
    activeGroup.ids.forEach((id, index) => {
      const size = sizes[index] ?? 0
      layout.set(id, {
        index,
        style: activeGroup.direction === 'row'
          ? { left: `${offset * 100}%`, width: `${size * 100}%`, top: 0, bottom: 0 }
          : { top: `${offset * 100}%`, height: `${size * 100}%`, left: 0, right: 0 },
      })
      offset += size
    })
    return layout
  }, [activeGroup])
  const replaceGroup = (group: SplitGroup, next: SplitGroup) => saveSplits(splits.map((item) => item === group ? next : item))
  const renderTab = (info: TermInfo) => {
    const index = stripTabs.indexOf(info)
    const label = tabLabel(info)
    const active = info.termId === activeId
    const group = splitGroupOf(splits, info.termId)
    const prewarmStatusId = info.prewarmed ? `${tabMenuId}-${info.termId}-prewarmed` : undefined
    return (
      <ContextMenu.Root key={info.termId}>
      <ContextMenu.Trigger asChild>
      <div
        className={cn('qn-terminal-tab relative flex shrink-0 items-center rounded-md px-0.5', active ? 'bg-qn-active text-qn-text' : activeGroup?.ids.includes(info.termId) ? 'text-qn-text' : 'text-qn-muted')}
        draggable={stripTabs.length > 1}
        onDragStart={(event) => {
          dragId.current = info.termId
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData(DRAG_TYPE, info.termId)
        }}
        onDragEnd={clearDrag}
        onDragOver={(event) => {
          const target = locateDrop(event, info.termId)
          if (target) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
          }
          setDrop((current) => current?.termId === target?.termId && current?.after === target?.after ? current : target)
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          setDrop((current) => current?.termId === info.termId ? null : current)
        }}
        onDrop={(event) => {
          const target = locateDrop(event, info.termId)
          if (target && dragId.current && event.dataTransfer.getData(DRAG_TYPE) === dragId.current) {
            event.preventDefault()
            move(dragId.current, target.termId, target.after)
          }
          clearDrag()
        }}
      >
        {drop?.termId === info.termId && (
          <span aria-hidden className={cn('pointer-events-none absolute inset-y-1 z-10 w-0.5 rounded-full bg-qn-accent', drop.after ? '-right-0.5' : '-left-0.5')} />
        )}
        <button
          type="button"
          className="max-w-32 truncate rounded px-1.5 py-1 text-ui-sm hover:text-qn-text focus-visible:outline-qn-outline-hover"
          aria-pressed={active}
          aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
          data-qn-tip={info.prewarmed ? t('{name}（由预热终端打开）', { name: label }) : label}
          onClick={() => focusPane(info.termId)}
          onKeyDown={(event) => {
            // 键盘排序：聚焦标签后按 Alt+←/→ 与相邻标签交换。
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
            const anchor = stripTabs[index + direction]
            if (!direction || !anchor) return
            event.preventDefault()
            move(info.termId, anchor.termId, direction > 0)
          }}
        >
          {info.agent && <AgentIcon agent={info.agent.kind} size={12} className="mr-1 align-[-2px]" />}
          {label}
        </button>
        {(() => {
          // 有 CLI 自报的状态时按它显示；否则沿用按输出节奏推断的运行中。
          const status = termStatus?.[info.termId]
          const mark = status ? terminalStatusMark(status, active, termSeen?.[info.termId] === true) : agentBusy?.[info.termId] ? 'working' : null
          if (!mark) return null
          const tip = terminalStatusLabel(status) ?? t('运行中')
          return (
            <span role="img" className="flex shrink-0 px-0.5" aria-label={tip} data-qn-tip={tip}>
              {mark === 'working' ? <LoadingIcon />
                : mark === 'blocked' ? (status?.kind === 'permission'
                  ? <ShieldAlert size={12} className="text-qn-warn" aria-hidden />
                  : <MessageSquare size={12} className="text-qn-warn" aria-hidden />)
                  : mark === 'error' ? <CircleAlert size={12} className="text-qn-danger" aria-hidden />
                    : <CircleCheck size={12} className="text-qn-ok" aria-hidden />}
            </span>
          )
        })()}
        <IconButton size="sm" label={t('关闭 {name}', { name: label })} disabled={disabled}
          onClick={() => requestClose([info])}>
          <X size={12} />
        </IconButton>
      </div>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('终端标签操作')} aria-describedby={prewarmStatusId}>
        {prewarmStatusId && (
          <>
            {/* Windows 中文字形略低于行框中心，微调勾号的位置。 */}
            <ContextMenu.Label id={prewarmStatusId} className="flex min-h-8 select-none items-center gap-2.5 px-2.5 py-1 text-qn-muted">
              <MenuItemContent icon={<CircleCheck size={14} aria-hidden
                className={cn('text-qn-ok', window.qn?.platform === 'win32' && getLocale() === 'zh' && 'translate-y-[0.5px]')} />}>
                {t('预热成功')}
              </MenuItemContent>
            </ContextMenu.Label>
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem icon={<Columns2 size={14} />} disabled={disabled || (group?.ids.length ?? 1) >= MAX_SPLIT_PANES}
          onSelect={() => { focusPane(info.termId); void create(undefined, info.termId) }}>{t('拆分并新建终端')}</ContextMenuItem>
        {group && (
          <ContextMenuItem icon={<Ungroup size={14} />} onSelect={() => saveSplits(removeSplitPane(splits, info.termId))}>
            {t('移出分屏')}
          </ContextMenuItem>
        )}
        {info.agent && (
          <ContextMenuItem icon={<LocateFixed size={14} />} disabled={!registered} onSelect={() => revealInSidebar(info)}>
            {t('在侧栏定位')}
          </ContextMenuItem>
        )}
        {info.agent && AGENT_CAPABILITIES[info.agent.kind].chat && (
          <ContextMenuItem icon={<MessageSquareShare size={14} />} disabled={disabled} onSelect={() => void continueInChat(info)}>
            {t('在对话中继续')}
          </ContextMenuItem>
        )}
        {terminalCoordinator && info.delegationReady && listed.has(info.termId) && (
          <ContextMenuItem icon={<Copy size={14} />} disabled={disabled} onSelect={() => void copyDelegationGuide(info.termId)}>
            {t('复制派发说明')}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem disabled={disabled} onSelect={() => requestClose([info])}>{t('关闭终端')}</ContextMenuItem>
        <ContextMenuItem disabled={disabled || stripTabs.length < 2}
          onSelect={() => requestClose(stripTabs.filter((tab) => tab !== info))}>{t('关闭其他终端')}</ContextMenuItem>
        <ContextMenuItem disabled={disabled || index === stripTabs.length - 1}
          onSelect={() => requestClose(stripTabs.slice(index + 1))}>{t('关闭右侧终端')}</ContextMenuItem>
        <ContextMenuItem danger disabled={disabled} onSelect={() => requestClose(stripTabs)}>{t('关闭全部终端')}</ContextMenuItem>
      </ContextMenuContent>
      </ContextMenu.Root>
    )
  }

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-qn-border px-2">
        <Terminal size={14} className="ml-1 shrink-0 text-qn-muted" aria-hidden />
        <span className="mr-1 shrink-0 text-ui-sm text-qn-muted">{t('终端')}</span>
        <div className="qn-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {activeChip && renderTab(activeChip)}
          {stripUnits.map((unit) => unit.group ? (
            <div key={unit.group.ids.join('|')} role="group" aria-label={t('分屏组')}
              className="flex shrink-0 items-center gap-0.5 rounded-md border border-qn-border px-0.5">
              {unit.group.direction === 'row'
                ? <Columns2 size={12} className="mx-0.5 shrink-0 text-qn-muted" aria-hidden />
                : <Rows2 size={12} className="mx-0.5 shrink-0 text-qn-muted" aria-hidden />}
              {unit.tabs.map(renderTab)}
            </div>
          ) : unit.tabs.map(renderTab))}
        </div>
        {activeUrl && (
          <button type="button" className="flex h-6 max-w-44 shrink-0 items-center gap-1 rounded-md border border-qn-border px-1.5 text-ui-xs text-qn-muted hover:text-qn-text focus-visible:outline-qn-outline-hover"
            data-qn-tip={t('在内置浏览器预览 {url}', { url: terminalPreviewUrl(activeUrl) })}
            aria-label={t('在内置浏览器预览 {url}', { url: terminalPreviewUrl(activeUrl) })}
            onClick={() => openBrowserPreviewLink(terminalPreviewUrl(activeUrl))}>
            <Globe size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{terminalUrlLabel(activeUrl)}</span>
          </button>
        )}
        <div ref={setActionsHost} className="flex shrink-0 items-center gap-1 empty:hidden" data-terminal-input />
        {activeTab?.agent && listed.has(activeTab.termId) && registered && (
          <DispatchButton targetId={targetId} cwd={cwd} terminalId={activeTab.termId} disabled={disabled} />
        )}
        {activeTab?.agent && AGENT_CAPABILITIES[activeTab.agent.kind].chat && (
          <IconButton size="sm" label={t('在对话中继续')} disabled={disabled} onClick={() => void continueInChat(activeTab)}>
            <MessageSquareShare size={14} />
          </IconButton>
        )}
        {/* 左组是针对当前终端内容的操作，右组管理面板与标签（拆分、新建、最大化、收起）。 */}
        {activeTab && <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-qn-border" />}
        <Menu>
          <MenuTrigger asChild>
            <IconButton size="sm" label={t('拆分终端')}
              disabled={disabled || !activeTab || (activeGroup?.ids.length ?? 1) >= MAX_SPLIT_PANES}>
              <Columns2 size={14} />
            </IconButton>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem icon={<Terminal size={14} />} onSelect={() => void create(undefined, activeId)}>{t('拆分并新建终端')}</MenuItem>
            {launchable.length > 0 && <MenuSeparator />}
            {launchable.map((agent) => (
              <MenuItem key={agent} icon={<AgentIcon agent={agent} size={14} />} onSelect={() => void create({ kind: agent }, activeId)}>
                {t('拆分并启动 {agent}', { agent: AGENT_LABELS[agent] })}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
        {activeGroup && activeId && (
          <>
            <IconButton size="sm" label={activeGroup.direction === 'row' ? t('改为上下排列') : t('改为左右排列')}
              onClick={() => saveSplits(setSplitDirection(splits, activeId!, activeGroup.direction === 'row' ? 'column' : 'row'))}>
              {activeGroup.direction === 'row' ? <Rows2 size={14} /> : <Columns2 size={14} />}
            </IconButton>
            <IconButton size="sm" label={t('将当前终端移出分屏')} onClick={() => saveSplits(removeSplitPane(splits, activeId!))}>
              <Ungroup size={14} />
            </IconButton>
          </>
        )}
        <IconButton size="sm"
          label={quickAgent ? t('在终端中启动 {agent}', { agent: AGENT_LABELS[quickAgent] }) : t('新建终端')}
          disabled={disabled} onClick={() => void create(quickAgent ? { kind: quickAgent } : undefined)}>
          <Plus size={15} />
        </IconButton>
        {launchable.length > 0 && (
          <Menu>
            <MenuTrigger asChild>
              <IconButton size="sm" label={t('在终端中启动 Agent')} disabled={disabled}>
                <ChevronDown size={13} />
              </IconButton>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem icon={<Terminal size={14} />} onSelect={() => void create()}>{t('新建终端')}</MenuItem>
              <MenuSeparator />
              {launchable.map((agent) => (
                <MenuItem key={agent} icon={<AgentIcon agent={agent} size={14} />} onSelect={() => void create({ kind: agent })}>
                  {t('在终端中启动 {agent}', { agent: AGENT_LABELS[agent] })}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        )}
        <IconButton
          size="sm"
          label={expanded ? t('还原终端面板') : t('最大化终端面板')}
          onClick={() => transitionLayout('terminal', () => {
            const dock = useTerminalDock.getState()
            dock.remember(scope, { expanded: !dock.preferences[scope]?.expanded })
          })}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </IconButton>
        <IconButton size="sm" label={t('收起终端面板')} onClick={() => useTerminalDock.getState().close()}>
          <X size={14} />
        </IconButton>
      </div>
      {!ready && <div className="shrink-0 px-3 py-1 text-ui-sm text-qn-warn" role="status">{t('目标未连接')}</div>}
      {warning?.scope === scope && (
        <div className="shrink-0 px-2 pt-2">
          <ErrorNote
            message={warning.message}
            onRetry={ready && !busy ? () => setReload((previous) => previous + 1) : undefined}
            onClose={() => setWarning(null)}
          />
        </div>
      )}
      {confirmClose && (
        <Modal title={t('关闭终端？')} onClose={() => setConfirmClose(null)} width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmClose(null)}>{t('取消')}</button>
              <button type="button" className="qn-button bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active enabled:active:bg-qn-danger-button-active"
                onClick={() => {
                  const { termIds } = confirmClose
                  setConfirmClose(null)
                  void closeAll(termIds)
                }}>{t('关闭')}</button>
            </div>
          )}>
          <p className="text-qn-muted">{t('「{name}」中的 Agent 正在工作，关闭会结束它。对话记录会保留，之后可从侧栏继续。', { name: confirmClose.label })}</p>
        </Modal>
      )}
      <div ref={setPaneBox} className="relative min-h-0 flex-1">
        {open && activeTab?.agent && (
          // 悬浮在终端区右上角，不占终端行数。
          <WorkerTray key={activeTab.termId} targetId={targetId} terminalId={activeTab.termId} />
        )}
        {pendingLaunch ? (
          // term.open 返回前盖住旧标签与空状态，点击后立即看到正在启动的 Agent。
          <TerminalLaunchOverlay agent={pendingLaunch.agent} startedAt={pendingLaunch.startedAt} phase="connecting" className="z-30" />
        ) : ready && loading && !tabs.length && <div className="p-3"><Spinner label={t('正在读取终端…')} /></div>}
        {!tabs.length && !(ready && loading) && !unsupported && !pendingLaunch && (
          <EmptyState>{ready ? t('点击新建终端，在当前项目中启动 shell。') : t('连接目标后可打开终端。')}</EmptyState>
        )}
        {tabs.map((info) => {
          const pane = paneLayout.get(info.termId)
          const focused = info.termId === activeId
          const visible = open && (pane !== undefined || focused)
          return (
            <div key={`${info.termId}:${info.startedAt}`} style={pane?.style}
              ref={(node) => { if (node) paneNodes.current.set(info.termId, node); else paneNodes.current.delete(info.termId) }}
              // 隐藏的标签页外壳也铺满整块区域，不关掉命中会盖住排在它前面的当前终端，快捷键栏和终端都点不动。
              className={cn('absolute', !pane && 'inset-0', !visible && 'pointer-events-none', pane && pane.index > 0
                && (activeGroup?.direction === 'row' ? 'border-l border-qn-border' : 'border-t border-qn-border'))}>
              {pane && focused && <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-qn-accent" />}
              <TerminalTab targetId={targetId} cwd={cwd} info={info} ready={ready}
                visible={visible} focused={focused}
                onFocusPane={() => focusPane(info.termId)} actionsHost={actionsHost}
                status={mergeFooter && focused && open
                  ? <TargetStatusItems targetId={targetId} project={footerProject} active={open} compact cliUpdates={expanded} />
                  : undefined} />
            </div>
          )
        })}
        {open && activeGroup && (() => {
          const sizes = splitSizes(activeGroup)
          const row = activeGroup.direction === 'row'
          const total = row ? boxSize.width : boxSize.height
          let offset = 0
          return sizes.slice(0, -1).map((size, index) => {
            offset += size
            const pair = size + (sizes[index + 1] ?? 0)
            const min = Math.min(MIN_SPLIT_FRACTION, pair / 2) * total
            return (
              <div key={`${activeGroup.ids[index]}|${activeGroup.ids[index + 1]}`}
                className={cn('absolute z-20 flex', row ? 'inset-y-0 -translate-x-1/2' : 'inset-x-0 -translate-y-1/2 flex-col')}
                style={row ? { left: `${offset * 100}%` } : { top: `${offset * 100}%` }}>
                <ResizeHandle orientation={row ? 'vertical' : 'horizontal'} label={t('调整分屏大小')}
                  value={size * total} min={min} max={Math.max(min, pair * total - min)}
                  onChange={(next) => { if (total > 0) replaceGroup(activeGroup, resizeSplitPair(activeGroup, index, next / total)) }}
                  onReset={() => replaceGroup(activeGroup, equalizeSplitPair(activeGroup, index))} />
              </div>
            )
          })
        })()}
      </div>
      {open && showsAgent && !mergeFooter && (
        // 终端对话底栏照搬主聊底栏：CLI 自带的快捷键提示留在终端内，这里补目标、项目、分支和资源占用。
        <div className="@container shrink-0 border-t border-qn-border">
          <div className="flex min-h-6 items-baseline gap-x-2 px-3 py-0.5 text-ui-xs text-qn-muted @max-[30rem]:flex-wrap @max-[30rem]:gap-y-1 @min-[30rem]:gap-x-3">
            <TargetStatusItems targetId={targetId} project={footerProject} active={open} cliUpdates={expanded} />
          </div>
        </div>
      )}
    </>
  )
}

export function TerminalDock() {
  useAgentTerminalSync()
  const targetId = useCodex((state) => state.currentTargetId)
  const cwd = useCodex((state) => state.currentCwd)
  const projectScope = terminalScope(targetId, cwd)
  const scope = useCodex(currentTerminalScope)
  const open = useTerminalDockOpen()
  const prefs = useTerminalDock((state) => state.preferences[scope])
  const expanded = open && prefs?.expanded === true
  const height = prefs?.height ?? DEFAULT_TERMINAL_HEIGHT
  const [visitedProject, setVisitedProject] = useState<string | null>(null)

  useEffect(() => {
    const { newRequest, focusRequest } = useTerminalDock.getState()
    if (newRequest && newRequest.scope !== scope) {
      useTerminalDock.getState().finishLaunch(newRequest.launchId)
      useTerminalDock.setState({ newRequest: null })
    }
    if (focusRequest && focusRequest.scope !== scope) useTerminalDock.setState({ focusRequest: null })
  }, [scope])

  useEffect(() => {
    if (open) setVisitedProject(projectScope)
  }, [open, projectScope])
  if (!open && visitedProject !== projectScope) return null

  return (
    <section
      id="qn-terminal-panel"
      aria-label={t('终端面板')}
      className={cn('qn-vt-terminal relative flex min-h-0 flex-col border-t border-qn-border bg-qn-bg',
        expanded ? 'flex-1' : 'max-h-[65%] shrink-0', !open && 'hidden')}
      style={expanded ? undefined : { height }}
    >
      {!expanded && <ResizeHandle
        orientation="horizontal"
        direction={-1}
        value={height}
        onChange={(next) => useTerminalDock.getState().remember(scope, { height: next })}
        onReset={() => useTerminalDock.getState().remember(scope, { height: DEFAULT_TERMINAL_HEIGHT })}
        min={MIN_TERMINAL_HEIGHT}
        max={MAX_TERMINAL_HEIGHT}
        label={t('调整终端面板高度')}
        className="absolute inset-x-0 -top-1 z-10"
      />}
      {targetId && cwd ? (
        <TerminalPanel key={projectScope} targetId={targetId} cwd={cwd} scope={scope} open={open} expanded={expanded} />
      ) : (
        <>
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-qn-border px-3 text-ui-sm text-qn-muted">
            <span>{t('终端')}</span>
            <IconButton size="sm" label={t('收起终端面板')} onClick={() => useTerminalDock.getState().close()}><X size={14} /></IconButton>
          </div>
          <EmptyState>{t('先在左侧选择一个项目。')}</EmptyState>
        </>
      )}
    </section>
  )
}
