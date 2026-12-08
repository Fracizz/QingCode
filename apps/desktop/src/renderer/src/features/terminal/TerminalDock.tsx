import type { TermInfo } from '@qn/protocol'
import { ChevronDown, Maximize2, MessageSquareShare, Minimize2, Plus, Terminal, X, Zap } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { AGENT_LABELS, t, translateMessage } from '@qn/codex-client'
import { AgentIcon } from '../../components/AgentIcon'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../../components/primitives'
import { ResizeHandle } from '../../components/ResizeHandle'
import { EmptyState, ErrorNote, IconButton, Spinner } from '../../components/ui'
import { BackendCallError } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'
import { continueTerminalInChat, terminalAgentLaunch, terminalAgents, type TerminalAgentRequest } from './agentConversation'
import { agentTerminalEntries, useAgentTerminals, useAgentTerminalSync, useAgentTerminalTitles } from './agentTerminals'
import { currentTerminalScope, DEFAULT_TERMINAL_HEIGHT, MAX_TERMINAL_HEIGHT, MIN_TERMINAL_HEIGHT, terminalScope, useTerminalDock } from './dockState'
import { restoreTerminalTabs } from './terminalModel'

const TerminalView = lazy(() => import('./TerminalView'))

function TerminalTab({ visible, ...props }: {
  visible: boolean; ready: boolean; targetId: string; cwd: string; info: TermInfo; actionsHost: HTMLDivElement | null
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
  const [terminals, setTerminals] = useState<TermInfo[]>([])
  const { tabs, activeId } = restoreTerminalTabs(
    terminals.filter(({ termId }) => (owners?.[termId] ?? projectScope) === scope
      || (scope === projectScope && termId === rememberedTab)), cwd, rememberedTab ?? null,
  )
  const [loading, setLoading] = useState(ready)
  const [busy, setBusy] = useState(false)
  const [warning, setWarning] = useState<{ scope: string; message: string } | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [reload, setReload] = useState(0)
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null)
  const mounted = useRef(false)
  const listing = useRef(false)
  const changes = useRef(0)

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
    setLoading(true)
    setWarning(null)
    setUnsupported(false)
    void serverCall(targetId, 'term.list', {}).then(({ terminals }) => {
      // 同一份列表也用于侧栏标出在终端中运行的对话。
      if (!current || version !== changes.current) return
      useAgentTerminals.getState().setEntries(targetId, agentTerminalEntries(terminals))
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

  const create = useCallback(async (agent?: TerminalAgentRequest) => {
    setBusy(true)
    setWarning(null)
    const dock = useTerminalDock.getState()
    const termId = scope === projectScope ? undefined : crypto.randomUUID()
    // 先登记归属，切换对话后并行返回的 term.list 也能正确识别新标签。
    if (termId) dock.rememberOwner(targetId, termId, scope)
    try {
      // Agent 终端只传类型、续接会话与设置里的路径，启动命令由目标 server 按官方参数拼装。
      const launch = agent ? terminalAgentLaunch(useSettings.getState().settings, targetId, agent) : undefined
      const info = await serverCall(targetId, 'term.open', { cwd, ...(termId ? { termId } : {}), ...(launch ? { agent: launch } : {}) })
      changes.current++
      dock.remember(scope, { activeId: info.termId })
      // 标签加载前输出由 daemon 缓冲，避免快速切换项目时遗留订阅。
      void serverCall(targetId, 'term.detach', { termId: info.termId }).catch(() => {})
      useAgentTerminals.getState().bump()
      if (mounted.current) {
        setTerminals((previous) => [...previous.filter((tab) => tab.termId !== info.termId), info])
      }
    } catch (err) {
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
    if (ready && !unsupported) void create(newRequest.agent)
  }, [open, newRequest, scope, ready, loading, busy, unsupported, create])

  useEffect(() => {
    if (!open || focusRequest?.scope !== scope || listing.current || loading) return
    if (useTerminalDock.getState().focusRequest !== focusRequest) return
    useTerminalDock.setState({ focusRequest: null })
    // 终端已关闭时（如被其他客户端结束）保持当前标签，侧栏标记在下次同步后消失。
    if (!tabs.some((tab) => tab.termId === focusRequest.termId)) useAgentTerminals.getState().bump()
  }, [open, focusRequest, scope, loading, tabs])

  const close = async (termId: string) => {
    setBusy(true)
    setWarning(null)
    try {
      await serverCall(targetId, 'term.close', { termId })
      changes.current++
      useAgentTerminals.getState().bump()
      if (mounted.current) {
        setTerminals((previous) => previous.filter((tab) => tab.termId !== termId))
      }
      useTerminalDock.getState().rememberOwner(targetId, termId)
    } catch (err) {
      if (mounted.current) setWarning({ scope, message: translateMessage(friendlyError(err, t('关闭终端失败'))) })
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const disabled = !ready || busy || loading || unsupported
  const settings = useSettings((state) => state.settings)
  const availability = useCodex((state) => state.agents[targetId])
  const launchable = terminalAgents(settings, targetId, availability)
  // 「＋」跟随设置里的「新对话默认 Agent」：可在终端启动时直接启动它，否则退回普通 shell；shell 仍在下拉菜单里。
  const defaultAgent = useCodex((state) => state.defaultAgentFor(targetId))
  const quickAgent = launchable.includes(defaultAgent) ? defaultAgent : null
  const activeTab = tabs.find((tab) => tab.termId === activeId)
  const titles = useAgentTerminalTitles(targetId)
  const continueInChat = async (info: TermInfo) => {
    setWarning(null)
    const error = await continueTerminalInChat(targetId, cwd, info)
    if (error && mounted.current) setWarning({ scope, message: error })
  }

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-qn-border px-2">
        <Terminal size={14} className="ml-1 shrink-0 text-qn-muted" aria-hidden />
        <span className="mr-1 shrink-0 text-ui-sm text-qn-muted">{t('终端')}</span>
        <div className="qn-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((info, index) => {
            const name = info.agent ? AGENT_LABELS[info.agent.kind] : info.shell.split(/[\\/]/).at(-1) || t('终端')
            // Agent 终端优先显示关联会话的标题，随 CLI 里的重命名更新。
            const label = titles[info.termId] ?? `${name} ${index + 1}`
            const active = info.termId === activeId
            return (
              <div key={info.termId} className={cn('flex shrink-0 items-center rounded-md px-0.5', active ? 'bg-qn-active text-qn-text' : 'text-qn-muted')}>
                <button
                  type="button"
                  className="max-w-32 truncate rounded px-1.5 py-1 text-ui-sm hover:text-qn-text focus-visible:outline-qn-outline-hover"
                  aria-pressed={active}
                  data-qn-tip={info.prewarmed ? t('{name}（由预热终端打开）', { name: label }) : label}
                  onClick={() => useTerminalDock.getState().remember(scope, { activeId: info.termId })}
                >
                  {info.agent && <AgentIcon agent={info.agent.kind} size={12} className="mr-1 align-[-2px]" />}
                  {label}
                  {/* prewarmed 只由 daemon 在领取到已启动、仍存活的预热终端时置位，未领取或回退为正常启动时不会出现。 */}
                  {info.prewarmed && (
                    <Zap size={11} className="ml-1 inline align-[-1px] text-qn-ok" role="img" aria-label={t('预热')} />
                  )}
                </button>
                <IconButton size="sm" label={t('关闭 {name}', { name: label })} disabled={disabled}
                  onClick={() => void close(info.termId)}>
                  <X size={12} />
                </IconButton>
              </div>
            )
          })}
        </div>
        <div ref={setActionsHost} className="flex shrink-0 items-center gap-1 empty:hidden" data-terminal-input />
        {activeTab?.agent && (
          <IconButton size="sm" label={t('在对话中继续')} disabled={disabled} onClick={() => void continueInChat(activeTab)}>
            <MessageSquareShare size={14} />
          </IconButton>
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
        <IconButton size="sm" label={t('收起终端面板')} onClick={useTerminalDock.getState().close}>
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
      <div className="relative min-h-0 flex-1">
        {ready && loading && !tabs.length && <div className="p-3"><Spinner label={t('正在读取终端…')} /></div>}
        {!tabs.length && !(ready && loading) && !unsupported && (
          <EmptyState>{ready ? t('点击新建终端，在当前项目中启动 shell。') : t('连接目标后可打开终端。')}</EmptyState>
        )}
        {tabs.map((info) => (
          <TerminalTab key={`${info.termId}:${info.startedAt}`} targetId={targetId} cwd={cwd} info={info} ready={ready}
            visible={open && info.termId === activeId} actionsHost={actionsHost} />
        ))}
      </div>
    </>
  )
}

export function TerminalDock() {
  useAgentTerminalSync()
  const targetId = useCodex((state) => state.currentTargetId)
  const cwd = useCodex((state) => state.currentCwd)
  const projectScope = terminalScope(targetId, cwd)
  const scope = useCodex(currentTerminalScope)
  const open = useTerminalDock((state) => state.openScopes.has(scope))
  const prefs = useTerminalDock((state) => state.preferences[scope])
  const expanded = open && prefs?.expanded === true
  const height = prefs?.height ?? DEFAULT_TERMINAL_HEIGHT
  const [visitedProject, setVisitedProject] = useState<string | null>(null)

  useEffect(() => {
    const { newRequest, focusRequest } = useTerminalDock.getState()
    if (newRequest && newRequest.scope !== scope) useTerminalDock.setState({ newRequest: null })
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
            <IconButton size="sm" label={t('收起终端面板')} onClick={useTerminalDock.getState().close}><X size={14} /></IconButton>
          </div>
          <EmptyState>{t('先在左侧选择一个项目。')}</EmptyState>
        </>
      )}
    </section>
  )
}
