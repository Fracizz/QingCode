import { threadTools, toolsKey } from '@qn/codex-client'
import {
  applyNotification, applyServerRequest, CodexRpc, createDeltaBuffer, emptyState, failActiveThreads, interruptOnServerRestart,
  interruptTurn, interruptTurnIdOf, isStreamDelta, t, type ServerNotification, type ServerRequest,
} from '@qn/codex-client'
import { agentChatEnabled, type ServerResult } from '@qn/protocol'
import type { AgentKind } from '../../../shared/backendApi'
import { call, on, onBackendRestart } from '../lib/backend'
import { attachResult, BackendCodexTransport, maxSeq, openSeq } from '../lib/codexTransport'
import { describeCodexOpenError, friendlyError } from '../lib/errors'
import {
  agentLabel, AGENTS, classifyAgentOpenError, DEFAULT_AGENT, emptyAgentStatus, exitedAgentOf,
  preferredAgent, sessionKey, type AgentAvailability,
} from '../lib/agents'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { useRateLimits } from './rateLimits'
import { resetDraftAccess, resetTargetAccess, targetAgentKeyPrefix } from '../features/access/accessModel'
import { configuredAgentOpen } from '../features/access/openConfig'
import { threadKey } from '../lib/threads'
import { useModels } from './models'
import { skillsKey, useSkills } from './skills'
import { restoreTargetConnection, useTargets } from './targets'
import { useThreadPrefs } from './threadPrefs'
import { readingThread } from '../features/agentctl/viewingConversation'
import { markThreadUnread, parseUnreadChange, pullThreadUnread } from './unreadSync'
import { failureFor, isOpeningChat, type ChatAddress, type CodexStore, type TargetSession } from './codexState'

const AUTO_ARCHIVE_INTERVAL_MS = 60 * 60 * 1000
// 自动探测失败后的冷却时间；用户手动"重新检测"或链路重连时不受限制。
const OPEN_RETRY_COOLDOWN_MS = 30_000
// Codex 不可用时的自动复查间隔：5 秒起翻倍，最长 1 分钟。
const CODEX_RECHECK_BASE_MS = 5_000
const CODEX_RECHECK_MAX_MS = 60_000

export function createCodexSessions({ get, set }: CodexStore, {
  onNotification, resetThreadLists, expireSides, flushPending, pausePending, archiveInactiveLocalThreads,
}: {
  resetThreadLists: (targetId: string) => void
  onNotification: (session: TargetSession, notification: ServerNotification) => void
  expireSides: (targetId: string, agent: AgentKind, threadId?: string) => void
  flushPending: (chat: ChatAddress) => Promise<void>
  pausePending: (chat: ChatAddress, message: string) => void
  archiveInactiveLocalThreads: (days: number, isCurrent: () => boolean) => Promise<void>
}) {
  let subscribed = false
  let offEvents: Array<() => void> = []

  const opening = new Map<string, Promise<boolean>>()
  const restartEpochs = new Map<string, number>()
  const probing = new Map<string, Promise<void>>()
  const agentProbes = new Map<string, Promise<void>>()
  // 流式增量先缓冲、定时合并成一次 set（见 createDeltaBuffer）；其他通知和任何会话写入前都会先冲刷，保证写入顺序不变。
  const deltas = createDeltaBuffer((key, list) => {
    set((state) => {
      const session = state.sessions[key]
      if (!session) return state
      const next = list.reduce(applyNotification, session.state)
      if (next === session.state) return state
      return { sessions: { ...state.sessions, [key]: { ...session, state: next } } }
    })
  })
  const flushDeltas = deltas.flush

  const patchSession = (key: string, update: (session: TargetSession) => TargetSession): void => {
    flushDeltas(key)
    set((state) => {
      const session = state.sessions[key]
      if (!session) return state
      let next = update(session)
      if (next === session) return state
      if (next.state !== session.state && next.approvalSubmissions?.size) {
        const active = [...next.approvalSubmissions].filter(([id, { threadId }]) =>
          next.state.threads[threadId]?.pendingApprovals.some((approval) => approval.requestId === id))
        if (active.length !== next.approvalSubmissions.size) {
          next = { ...next, approvalSubmissions: active.length ? new Map(active) : undefined }
        }
      }
      return { sessions: { ...state.sessions, [key]: next } }
    })
  }

  const patchAgent = (targetId: string, agent: AgentKind, status: AgentAvailability): void => {
    const current = get().agents[targetId]?.[agent]
    // 定期探测多半结果不变：不换引用，免得订阅 Agent 状态的界面每轮都重绘。
    if (current && current.state === status.state && current.detail === status.detail && current.version === status.version) return
    set((state) => ({
      agents: {
        ...state.agents,
        [targetId]: { ...(state.agents[targetId] ?? emptyAgentStatus()), [agent]: status },
      },
    }))
  }

  const statusFor = (targetId: string, agent: AgentKind): AgentAvailability | undefined =>
    get().agents[targetId]?.[agent]

  const defaultFor = (targetId: string): AgentKind => {
    const { settings } = useSettings.getState()
    return preferredAgent(
      get().agents[targetId],
      settings.defaultAgents[targetId],
      AGENTS.filter((agent) => agentPrefs(settings, targetId, agent).enabled),
    )
  }

  const openParams = (targetId: string, agent: AgentKind) =>
    configuredAgentOpen(agent, agentPrefs(useSettings.getState().settings, targetId, agent))

  const configDirFor = (targetId: string, agent: AgentKind): string | undefined => {
    const params = openParams(targetId, agent)
    return params.codexHome ?? params.claudeConfigDir
  }

  const sessionFor = (targetId: string, agent: AgentKind): TargetSession => {
    const key = sessionKey(targetId, agent)
    const existing = get().sessions[key]
    if (existing) return existing

    const transport = new BackendCodexTransport(targetId, agent)
    const rpc = new CodexRpc(transport, { timeoutMs: 30_000 })
    const session: TargetSession = {
      key,
      targetId,
      agent,
      rpc,
      transport,
      state: emptyState(),
      threadsAwaitingResume: new Set(),
      opened: false,
      openedConfig: null,
      opening: false,
      openError: null,
      openFailure: null,
      openFailedAt: null,
      agentVersion: null,
      lastSeq: null,
    }
    set((state) => ({ sessions: { ...state.sessions, [key]: session } }))

    rpc.onNotification((notification: ServerNotification) => {
      if (isStreamDelta(notification)) {
        deltas.push(key, notification)
        return
      }
      patchSession(key, (current) => {
        const state = applyNotification(current.state, notification)
        return state === current.state ? current : { ...current, state }
      })
      onNotification(session, notification)
    })
    rpc.onServerRequest((request: ServerRequest) => {
      patchSession(key, (current) => {
        const state = applyServerRequest(current.state, request)
        return state === current.state ? current : { ...current, state }
      })
    })
    return session
  }

  const prefetchSkills = (session: TargetSession, force = false): void => {
    const { targetId, agent, rpc, openedConfig } = session
    const cwd = get().currentTargetId === targetId ? get().currentCwd : null
    if (cwd && agent !== 'pi') {
      void useSkills.getState().load(skillsKey(targetId, agent, cwd, openedConfig?.directory), cwd, rpc, force)
    }
  }

  const ensureOpen = async (targetId: string, agent: AgentKind = DEFAULT_AGENT, autoConnect = true): Promise<boolean> => {
    const key = sessionKey(targetId, agent)
    const current = get().sessions[key]
    const params = openParams(targetId, agent)
    const directory = params.codexHome ?? params.claudeConfigDir
    const busy = opening.get(key)
    if (busy) return (await busy) && ensureOpen(targetId, agent, autoConnect)
    if (current?.opened && current.openedConfig?.directory === directory && current.openedConfig?.claudeSdk === params.claudeSdk) return true

    const session = sessionFor(targetId, agent)
    const restartEpoch = restartEpochs.get(key)
    patchSession(key, (value) => ({ ...value, opening: true, openError: null }))

    const task = (async () => {
      try {
        // 断线期间切到终端模式时，目标上的新连接不知道之前用过 SDK，要明确告知才会撤销定时发送的授权。
        const leavesSdk = session.openedConfig?.claudeSdk && !params.claudeSdk
        const open = () => call('server.req', {
          targetId, method: 'codex.open', params: leavesSdk ? { ...params, claudeSdk: false } : params,
        })
        const previousTarget = useTargets.getState().states[targetId]
        const opened = await open().catch(async (err: unknown) => {
          if ((err as { code?: unknown })?.code !== 'not_connected') throw err
          const currentTarget = useTargets.getState().states[targetId]
          const justConnected = currentTarget !== previousTarget && currentTarget?.state === 'ready'
          if (!justConnected && !(await restoreTargetConnection(targetId, autoConnect))) throw err
          if (restartEpoch !== restartEpochs.get(key)) return null
          return open()
        })
        if (restartEpoch !== restartEpochs.get(key)) return false
        const version =
          typeof (opened as { agentVersion?: unknown })?.agentVersion === 'string'
            ? ((opened as { agentVersion: string }).agentVersion)
            : null
        const capabilities = (opened as ServerResult<'codex.open'> | null)?.capabilities
        if (params.claudeSdk && capabilities?.chat !== true) throw new Error(t('当前目标不支持 Claude SDK 对话，请升级目标服务'))
        if (directory && capabilities?.agentConfigDir !== true) {
          throw new Error(t('目标服务暂不支持 Agent 配置目录，请升级目标服务后重试'))
        }
        const replaced = session.openedConfig !== null && session.openedConfig.directory !== directory
        if (replaced) {
          expireSides(targetId, agent)
          // 配置目录换了（账号/提供方可能不同），清掉旧目录的模型和额度。
          useModels.getState().invalidate(targetId, agent)
          useRateLimits.getState().reset(targetId, agent)
          const prefix = targetAgentKeyPrefix(targetId, agent)
          patchSession(key, (value) => ({ ...value, state: emptyState(), threadsAwaitingResume: new Set() }))
          set((state) => ({
            access: resetTargetAccess(state.access, targetId, agent),
            pendingSends: agent === 'codex'
              ? Object.fromEntries(Object.entries(state.pendingSends).filter(([key]) => !key.startsWith(prefix)))
              : state.pendingSends,
            threadLists: Object.fromEntries(Object.entries(state.threadLists).map(([id, list]) => [
              id, list.targetId === targetId ? { ...list, threads: list.threads.filter((thread) => thread.agent !== agent) } : list,
            ])),
            ...(state.currentTargetId === targetId ? {
              ...(state.currentAgent === agent && state.currentThreadId !== null ? {
                currentThreadId: null, currentAgent: defaultFor(targetId), draftAgentExplicit: false,
                notice: t('{agent} 配置目录已切换，请重新选择对话', { agent: agentLabel(agent) }),
              } : {}),
            } : {}),
          }))
        }
        let lastSeq = maxSeq(openSeq(opened), session.transport.getLastSeq())

        try {
          // 每个 agent 有独立的回放缓冲，attach 必须带上 agent。
          const attached = await call('server.req', {
            targetId,
            method: 'codex.attach',
            params: { agent, sinceSeq: lastSeq ?? 0 },
          })
          const info = attachResult(attached)
          lastSeq = maxSeq(lastSeq, info.lastSeq)
          if (info.truncated) {
            set({ notice: t('{agent} 历史缓冲已裁剪，请重新打开对话加载完整记录', { agent: agentLabel(agent) }) })
          }
        } catch (err) {
          if ((err as { code?: unknown })?.code === 'agent_restarting') throw err
          // 旧版 daemon 没有 attach 时仍能正常对话。
        }

        if (restartEpoch !== restartEpochs.get(key)) return false
        session.transport.setLastSeq(lastSeq)
        patchSession(key, (value) => ({
          ...value,
          opened: true,
          openedConfig: { directory, claudeSdk: params.claudeSdk, accessModes: capabilities?.accessModes === true,
            threadRecovery: capabilities?.threadRecovery,
            messageTranslation: capabilities?.messageTranslation,
            ephemeralFork: capabilities?.ephemeralFork,
            historyPreview: !!capabilities?.historyPreview,
            mcpStatus: capabilities?.mcpStatus === true,
            mcpReload: capabilities?.mcpReload === true,
            backgroundTasks: capabilities?.backgroundTasks },
          opening: false,
          openError: null,
          openFailure: null,
          openFailedAt: null,
          agentVersion: version,
          lastSeq,
        }))
        if (agent === 'codex') patchAgent(targetId, agent, { state: 'ready', ...(version ? { version } : {}) })
        // 每次打开都预取模型，重连时也重新读取；不等切换 Agent 或打开选择器。
        void useModels.getState().load(targetId, agent, session.rpc, true)
        const ready = get().sessions[key]
        if (ready) prefetchSkills(ready, true)
        if (replaced) void useRateLimits.getState().refresh(targetId, agent)
        for (const threadId of Object.keys(get().sessions[key]?.state.threads ?? {})) {
          void flushPending({ targetId, agent, threadId })
        }
        return true
      } catch (err) {
        if (restartEpoch !== restartEpochs.get(key)) return false
        const code = (err as { code?: unknown })?.code
        const target = useTargets.getState()
        const connectionError = target.states[targetId]
        const message = code === 'not_connected'
          ? friendlyError(connectionError?.state === 'error' ? connectionError.detail : undefined, t('项目主机未连接'))
          : agent === 'codex'
            ? describeCodexOpenError(err, targetId)
            : friendlyError(err, agent === 'pi' ? t('打开 Pi 失败') : t('打开 Claude 失败'))
        patchSession(key, (value) => ({
          ...value,
          opened: code === 'config_dir_busy' && value.opened,
          opening: false,
          openError: message,
          openFailure: err,
          openFailedAt: Date.now(),
        }))
        if (agent === 'codex' && code !== 'config_dir_busy') {
          patchAgent(targetId, agent, classifyAgentOpenError(agent, err))
        }
        return false
      } finally {
        opening.delete(key)
        patchSession(key, (value) => ({ ...value, opening: false }))
      }
    })()

    opening.set(key, task)
    return task
  }

  // Codex 探测为不可用时按退避自动复查：升级 Codex 的几分钟里可执行文件会缺失，
  // 若只靠用户操作触发探测，侧栏会一直停在“暂无对话”、草稿停在其他 Agent。
  const codexRechecks = new Map<string, { timer: ReturnType<typeof setTimeout>; attempt: number }>()
  const clearCodexRecheck = (targetId: string): void => {
    const pending = codexRechecks.get(targetId)
    if (pending) clearTimeout(pending.timer)
    codexRechecks.delete(targetId)
  }
  const scheduleCodexRecheck = (targetId: string): void => {
    const previous = codexRechecks.get(targetId)
    if (previous) clearTimeout(previous.timer)
    const attempt = (previous?.attempt ?? 0) + 1
    const delay = Math.min(CODEX_RECHECK_MAX_MS, CODEX_RECHECK_BASE_MS * 2 ** (attempt - 1))
    const timer = setTimeout(() => {
      if (codexRechecks.get(targetId)?.timer !== timer) return
      if (useTargets.getState().states[targetId]?.state !== 'ready') return clearCodexRecheck(targetId)
      void probeAgents(targetId)
    }, delay)
    codexRechecks.set(targetId, { timer, attempt })
  }
  const refreshTargetThreadLists = (targetId: string): void => {
    for (const { targetId: listTarget, cwd } of Object.values(get().threadLists)) {
      if (listTarget === targetId) void get().refreshThreads({ targetId, cwd }, { quiet: true })
    }
  }

  const probeAgent = async (targetId: string, agent: AgentKind, force = false): Promise<void> => {
    const key = sessionKey(targetId, agent)
    const busy = agentProbes.get(key)
    if (busy) {
      if (!force) return busy
      await busy.catch(() => undefined)
      return probeAgent(targetId, agent, true)
    }
    const task = (async () => {
      const session = get().sessions[key]
      if (session?.opened && session.openedConfig?.directory === configDirFor(targetId, agent) &&
        session.openedConfig?.claudeSdk === openParams(targetId, agent).claudeSdk) {
        if (force) void useModels.getState().load(targetId, agent, session.rpc, true)
        prefetchSkills(session, force)
        patchAgent(targetId, agent, {
          state: 'ready',
          ...(session.agentVersion ? { version: session.agentVersion } : {}),
        })
        return
      }
      // 已有探测结果时静默复查，不先切回“检查中”：列表刷新每轮都会探测，来回切换会让订阅界面整片重绘。
      const recheckQuietly = !force && statusFor(targetId, agent) !== undefined
      // codex.probe 只确认可执行文件存在。上次真实启动失败还没恢复时不能据此报就绪，否则列表每次刷新
      // 都会在“就绪”和“失败”之间来回切换，自动选择的默认 Agent 也跟着变。
      const failure = session && !session.opened && session.openFailedAt != null &&
        !['not_connected', 'config_dir_busy'].includes(String((session.openFailure as { code?: unknown } | null)?.code)) ? session.openFailure : null
      // 用户主动重新检测失败过的 Codex 时走下面的真实启动，结果才可信。
      if (agent === 'codex' && !(force && failure)) {
        const wasUnavailable = statusFor(targetId, agent)?.state === 'unavailable'
        if (!recheckQuietly) patchAgent(targetId, agent, { state: 'checking' })
        let status: AgentAvailability
        try {
          const { codexPath } = openParams(targetId, agent)
          const result = await call('server.req', { targetId, method: 'codex.probe', params: { codexPath } })
          const available = (result as ServerResult<'codex.probe'> | undefined)?.available
          // 保留失败但不标为不可用：列表刷新仍会重试启动，成功后自动恢复就绪。
          status = available === true ? failure ? { state: 'error', detail: session?.openError ?? undefined } : { state: 'ready' }
            : available === false ? { state: 'unavailable' } : { state: 'unknown' }
        } catch (err) {
          // 旧 daemon 没有此方法。保留未知状态，用户仍能正常打开对话。
          status = (err as { code?: unknown })?.code === 'method' ? { state: 'unknown' } : classifyAgentOpenError(agent, err)
        }
        const current = get().sessions[key]
        if (current === session && !current?.opening) {
          patchAgent(targetId, agent, status)
          if (status.state === 'unavailable') {
            // 可执行文件已不在，之前的启动失败随之过时；装回后按新安装重新判断。
            if (failure) patchSession(key, (value) => ({ ...value, openFailedAt: null }))
            scheduleCodexRecheck(targetId)
          } else {
            clearCodexRecheck(targetId)
            // 升级期间 npm 会暂时移走 codex 可执行文件；装回后补读列表，草稿 Agent 由 probeAgents 收尾时切回。
            if (wasUnavailable && status.state === 'ready') refreshTargetThreadLists(targetId)
          }
        }
        return
      }
      const status = statusFor(targetId, agent)
      if (
        !force && session && !session.opening && session.openFailedAt != null &&
        Date.now() - session.openFailedAt < OPEN_RETRY_COOLDOWN_MS &&
        (status?.state === 'unavailable' || status?.state === 'error')
      ) return
      if (!recheckQuietly) patchAgent(targetId, agent, { state: 'checking' })
      const ok = await ensureOpen(targetId, agent, false)
      const after = get().sessions[key]
      patchAgent(
        targetId,
        agent,
        ok
          ? { state: 'ready', ...(after?.agentVersion ? { version: after.agentVersion } : {}) }
          : classifyAgentOpenError(agent, after?.openFailure ?? new Error(after?.openError ?? '')),
      )
    })()
    agentProbes.set(key, task)
    try {
      await task
    } finally {
      agentProbes.delete(key)
    }
  }

  // 项目欢迎页与主动新建共用同一默认项，终端模式只影响启动方式。
  const syncDraftAgent = (targetId: string) => {
    set((state) => {
      if (state.currentTargetId !== targetId || state.currentThreadId) return state
      const nextAgent = defaultFor(targetId)
      if (state.currentAgent === nextAgent) return state
      const unavailable = state.agents[targetId]?.[state.currentAgent]?.state === 'unavailable'
      if (state.sending && !unavailable) return state
      const prefs = agentPrefs(useSettings.getState().settings, targetId, state.currentAgent)
      if (state.draftAgentExplicit && !unavailable && prefs.enabled && agentChatEnabled(state.currentAgent, prefs)) return state
      // 切换草稿 Agent 时，清除上一个 Agent 留在输入框里的错误。
      return { currentAgent: nextAgent, draftAgentExplicit: false, error: null, access: resetDraftAccess(state.access) }
    })
  }

  const probeAgents = async (targetId: string, force = false): Promise<void> => {
    const busy = probing.get(targetId)
    if (busy) {
      if (!force) return busy
      await busy.catch(() => undefined)
      return probeAgents(targetId, true)
    }
    const task = (async () => {
      await Promise.all(AGENTS.map((agent) => probeAgent(targetId, agent, force)))
      syncDraftAgent(targetId)
    })()
    probing.set(targetId, task)
    try {
      await task
    } finally {
      probing.delete(targetId)
    }
  }

  const interruptFor = async (
    targetId: string,
    agent: AgentKind,
    threadId: string | null,
    onError = (error: string) => set({ error }),
  ): Promise<void> => {
    if (!threadId) {
      set({ notice: t('当前没有运行中的 turn') })
      return
    }
    const session = get().sessions[sessionKey(targetId, agent)]
    if (!session) return
    const turnId = interruptTurnIdOf(session.state.threads[threadId])
    if (turnId === null) {
      set({ notice: t('当前没有运行中的 turn') })
      return
    }
    try {
      await interruptTurn(session.rpc, threadId, turnId)
      set({ notice: t('已发送停止请求') })
    } catch (err) {
      onError(friendlyError(err, t('中断失败')))
    }
  }

  const requireThreadSession = async (targetId: string, agent: AgentKind): Promise<TargetSession> => {
    const ready = await ensureOpen(targetId, agent)
    const session = get().sessions[sessionKey(targetId, agent)]
    if (ready && session) return session
    throw new Error(session?.openError ?? t('{agent} 未就绪', { agent: agentLabel(agent) }))
  }

  /**
   * 在当前目标的指定 agent 会话上，对 threadId 执行一次 RPC。
   * 失败时只有该会话正在显示才写入 error，侧栏里对其他会话的操作改用提示。
   */
  const withSession = async <T,>(
    agent: AgentKind,
    threadId: string,
    fallback: string,
    run: (session: TargetSession) => Promise<T>,
  ): Promise<T | null> => {
    const targetId = get().currentTargetId
    if (!targetId) {
      set({ error: t('请先选择目标') })
      return null
    }
    const chat = { targetId, agent, threadId }
    try {
      if (isOpeningChat(get(), chat)) throw new Error(t('请等待对话打开后重试'))
      const session = await requireThreadSession(targetId, agent)
      if (isOpeningChat(get(), chat)) throw new Error(t('请等待对话打开后重试'))
      return await run(session)
    } catch (err) {
      const message = friendlyError(err, fallback)
      set((state) => failureFor(state, chat, message))
      return null
    }
  }

  const init = () => {
    if (subscribed) return () => undefined
    subscribed = true
    let stopped = false
    let checkingArchive = false
    let checkAgain = false
    const initialSettings = useSettings.getState()
    let savedArchiveDays = initialSettings.loaded && !initialSettings.saving ? initialSettings.settings.general.autoArchiveDays : 0
    const checkArchive = () => {
      const days = savedArchiveDays
      const isCurrent = () => !stopped && savedArchiveDays === days &&
        useSettings.getState().settings.general.autoArchiveDays === days && useTargets.getState().states.local?.state === 'ready'
      if (!days || !isCurrent()) return
      if (checkingArchive) {
        checkAgain = true
        return
      }
      checkingArchive = true
      void archiveInactiveLocalThreads(days, isCurrent).catch(() => undefined).finally(() => {
        checkingArchive = false
        if (checkAgain) {
          checkAgain = false
          checkArchive()
        }
      })
    }
    const archiveTimer = setInterval(checkArchive, AUTO_ARCHIVE_INTERVAL_MS)
    offEvents = [
      onBackendRestart(() => {
        for (const session of Object.values(get().sessions)) {
          if (session.approvalSubmissions) patchSession(session.key, (value) => ({ ...value, approvalSubmissions: undefined }))
        }
      }),
      useSettings.subscribe((state, previous) => {
        if (!state.loaded) return
        const targetId = get().currentTargetId
        if (targetId && (!previous.loaded || state.settings.defaultAgents[targetId] !== previous.settings.defaultAgents[targetId]
          || AGENTS.some((agent) => agentPrefs(state.settings, targetId, agent).enabled !== agentPrefs(previous.settings, targetId, agent).enabled))) {
          syncDraftAgent(targetId)
        }
        if (state.saving) return
        const days = state.settings.general.autoArchiveDays
        if (savedArchiveDays === days && previous.settings.general.autoArchiveDays === days) return
        savedArchiveDays = days
        checkArchive()
      }),
      useTargets.subscribe((state, previous) => {
        if (state.states.local?.state === 'ready' && previous.states.local?.state !== 'ready') checkArchive()
      }),
      on('server.evt', (payload) => {
        if (payload.name === 'thread.tools') threadTools.update(toolsKey(null, payload.targetId), payload.payload)
        if (payload.name === 'thread.unread') {
          const change = parseUnreadChange(payload.payload)
          if (!change) return
          if (change.unread && readingThread(get(), { targetId: payload.targetId, agent: change.agent, threadId: change.threadId })) {
            markThreadUnread(payload.targetId, change.agent, change.threadId, false, change.failedAt)
          } else {
            useThreadPrefs.getState().setUnread(payload.targetId, threadKey(change.agent, change.threadId), change.unread)
          }
          return
        }
        if (payload.name === 'server.restarted') {
          resetThreadLists(payload.targetId)
          for (const session of Object.values(get().sessions)) {
            if (session.targetId !== payload.targetId) continue
            useModels.getState().invalidate(payload.targetId, session.agent)
            session.transport.resetLastSeq()
            for (const thread of Object.values(session.state.threads)) {
              if (thread.status === 'running' || thread.pendingApprovals.length) {
                pausePending({ targetId: session.targetId, agent: session.agent, threadId: thread.id }, t('上一轮未完成，队列已暂停'))
              }
            }
            patchSession(session.key, (value) => ({
              ...value,
              opened: false,
              lastSeq: null,
              state: interruptOnServerRestart(value.state),
              threadsAwaitingResume: new Set(Object.keys(value.state.threads)),
            }))
            expireSides(payload.targetId, session.agent)
            patchAgent(payload.targetId, session.agent, { state: 'unknown' })
          }
          return
        }
        const exitedAgent = exitedAgentOf(payload.name, payload.payload)
        if (!exitedAgent) return
        const key = sessionKey(payload.targetId, exitedAgent)
        const session = get().sessions[key]
        const restarting = (payload.payload as { restarting?: unknown } | null)?.restarting === true
        if (restarting) restartEpochs.set(key, (restartEpochs.get(key) ?? 0) + 1)
        // 只有真正打开过的会话才算"进程退出"；探测/启动失败（如目标机没装 codex）不是退出，
        // 否则在用 pi 时也会因为探测 codex 不停弹出提示。
        if (!session || (!session.opened && !restarting)) return
        const message = restarting
          ? t('{agent} 的运行任务因强制重启已中断', { agent: agentLabel(exitedAgent) })
          : t('{agent} 进程已退出', { agent: agentLabel(exitedAgent) })
        if (restarting) {
          for (const threadId of Object.keys(session.state.threads)) {
            pausePending({ targetId: payload.targetId, agent: exitedAgent, threadId }, t('Agent 已退出，队列已暂停'))
          }
        }
        useModels.getState().invalidate(payload.targetId, exitedAgent)
        patchSession(key, (value) => ({
          ...value,
          state: failActiveThreads(value.state, message),
          opened: false,
          openError: restarting ? null : t('{agent} 进程已退出，下次操作将重新启动', { agent: agentLabel(value.agent) }),
          ...(restarting ? {
            threadsAwaitingResume: new Set(Object.keys(value.state.threads)),
            openFailedAt: null,
          } : {}),
        }))
        expireSides(payload.targetId, exitedAgent)
        patchAgent(payload.targetId, exitedAgent, { state: 'unknown' })
        if (!restarting && get().currentTargetId === payload.targetId && get().currentAgent === exitedAgent) {
          set({ notice: t('{agent} 进程已退出，请重试', { agent: agentLabel(exitedAgent) }) })
        }
      }),
      on('target.receiving', ({ targetId }) => {
        for (const session of Object.values(get().sessions)) if (session.targetId === targetId) session.rpc.extendPending()
      }),
      on('target.state', (payload) => {
        if (payload.state !== 'ready') {
          resetThreadLists(payload.id)
          // 链路断过之后 agent 进程可能已经换了，下次操作必须重新 codex.open。
          // 失败冷却也一并清掉：重连后目标环境可能已变化（如刚装好 Agent），应立即重新探测。
          for (const session of Object.values(get().sessions)) {
            if (session.targetId !== payload.id || (!session.opened && session.openFailedAt == null && !session.approvalSubmissions)) continue
            useModels.getState().invalidate(payload.id, session.agent)
            patchSession(session.key, (value) => ({ ...value, opened: false, openFailedAt: null, approvalSubmissions: undefined }))
          }
          return
        }
        for (const session of Object.values(get().sessions)) {
          if (session.targetId === payload.id && (session.openFailure as { code?: unknown } | null)?.code === 'not_connected') {
            patchSession(session.key, (value) => ({ ...value, openError: null, openFailure: null, openFailedAt: null }))
          }
        }
        void pullThreadUnread(payload.id, (agent, threadId) => readingThread(get(), { targetId: payload.id, agent, threadId }))
        // 启动时项目可能先于连接恢复，就绪后才能查到这个目录的历史会话。
        if (get().currentTargetId === payload.id && get().currentCwd) void get().refreshThreads(undefined, { quiet: true, navigation: true })
        else void get().probeAgents(payload.id)
      }),
    ]
    checkArchive()
    for (const [targetId, value] of Object.entries(useTargets.getState().states)) {
      if (value?.state === 'ready') void pullThreadUnread(targetId, (agent, threadId) => readingThread(get(), { targetId, agent, threadId }))
    }
    return () => {
      stopped = true
      clearInterval(archiveTimer)
      for (const targetId of [...codexRechecks.keys()]) clearCodexRecheck(targetId)
      for (const off of offEvents) off()
      offEvents = []
      subscribed = false
    }
  }

  return { patchSession, flushDeltas, sessionFor, ensureOpen, statusFor, defaultFor, configDirFor, probeAgent, probeAgents,
    interruptFor, requireThreadSession, withSession, init }
}
