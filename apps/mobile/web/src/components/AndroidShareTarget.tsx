import { newTerminalConversation, t } from '@qn/codex-client'
import { useEffect, useRef, useState } from 'react'
import { agentLabel, mobileTerminalView, sessionKey } from '../agents'
import { useProjectTerminalSync, useVisibleWorkspaceThreads } from '../agentTerminals'
import { callDevice } from '../client'
import { MAX_IMAGES } from '../composerLogic'
import { prefsFor, resolveSelection } from '../models'
import { getWindowNativePort } from '../native'
import { mergeSharedDraft, parseSharePayload, parseShareSummaries, useTerminalShareReceiver, type ShareSummary } from '../shareDraft'
import { targetAgents, useApp } from '../store'
import { launchTerminal, newConversationRoute, singleConversationAgent, useTerminalLaunch } from '../terminalLaunch'
import { toast } from '../toast'
import type { AgentKind, Project } from '../types'
import { openWorkspaceThread, useWorkspace, workspaceProject } from '../workspace'
import type { WorkspaceThread } from '../workspaceModel'
import { Button, Dialog, Loading, Note } from './ui'

type Destination = { desktopId: string; project: Project; agent: AgentKind; threadId: string | null; draftId: string | null; terminal?: number }

function isDestination(destination: Destination, state: ReturnType<typeof useApp.getState>): boolean {
  return state.activeId === destination.desktopId && state.eventsConnected && (destination.terminal !== undefined
    ? useTerminalLaunch.getState().request?.id === destination.terminal
    : state.page === 'chat' && state.selectedTargetId === destination.project.targetId &&
      state.selectedProjectId === destination.project.id && state.selectedAgent === destination.agent &&
      state.selectedThreadId === destination.threadId && state.selectedLocalDraftId === destination.draftId)
}

const EMPTY_ROWS: readonly WorkspaceThread[] = []

// 「稍后处理」会卸载选择页。与内存草稿同寿命，只记已追加、待原生清理的分享编号。
const pendingCleanup = new Set<string>()

export function AndroidShareTarget() {
  const [items, setItems] = useState<ShareSummary[]>([])
  const [hidden, setHidden] = useState<string>()
  const generation = useRef(0)
  const supported = getWindowNativePort()?.shareVersion?.() === 1
  const booting = useApp((state) => state.booting)
  const paired = useApp((state) => state.connections.length > 0)
  const page = useApp((state) => state.page)

  function refresh() {
    const request = ++generation.current
    void callDevice<unknown>('share.list').then((result) => {
      if (request !== generation.current) return
      const next = parseShareSummaries(result)
      for (const id of pendingCleanup) {
        if (!next.some((item) => item.id === id)) pendingCleanup.delete(id)
      }
      setItems(next)
    }).catch(() => undefined)
  }

  useEffect(() => {
    if (!supported || booting) return
    refresh()
    window.addEventListener('qn-share-changed', refresh)
    window.addEventListener('qn-resume', refresh)
    return () => {
      ++generation.current
      window.removeEventListener('qn-share-changed', refresh)
      window.removeEventListener('qn-resume', refresh)
    }
  }, [supported, booting])

  const current = items[0]
  useEffect(() => {
    if (!current) return
    const timer = setTimeout(() => {
      setItems((previous) => previous.filter((item) => item.expiresAt > Date.now()))
      refresh()
    }, Math.max(0, current.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [current])

  if (!supported || booting || !current) return null
  if (hidden === current.id || page === 'form') {
    const added = pendingCleanup.has(current.id)
    return (
      <div className="qn-app-banner shrink-0 border-t border-qn-border bg-qn-panel px-3">
        <Note message={added ? t('已加入草稿') : t('有待处理的分享')}
          actionLabel={page === 'form' ? undefined : added ? t('清理暂存') : t('选择对话')}
          onAction={() => setHidden(undefined)} />
      </div>
    )
  }
  return <ShareDestination key={current.id} item={current} onLater={() => setHidden(current.id)} onPair={() => {
    setHidden(current.id)
    if (!paired) useApp.getState().openAddForm()
  }} onComplete={() => {
    ++generation.current
    setItems((previous) => previous.filter(({ id }) => id !== current.id))
    refresh()
  }} />
}

function ShareDestination({ item, onPair, onLater, onComplete }: { item: ShareSummary; onPair: () => void; onLater: () => void; onComplete: () => void }) {
  const connections = useApp((state) => state.connections)
  const selected = useApp((state) => state.activeId)
  const connected = useApp((state) => state.eventsConnected)
  const settings = useApp((state) => state.agentSettings)
  const currentThreads = useApp((state) => state.threads)
  const selectedProjectId = useApp((state) => state.selectedProjectId)
  const selectedTargetId = useApp((state) => state.selectedTargetId)
  const threadsLoading = useApp((state) => state.threadsLoading)
  const [desktopId, setDesktopId] = useState<string>()
  const [project, setProject] = useState<Project>()
  const [choosingAgent, setChoosingAgent] = useState(false)
  const [destination, setDestination] = useState<Destination>()
  const [exceedsDraft, setExceedsDraft] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [cleanupOnly, setCleanupOnly] = useState(() => pendingCleanup.has(item.id))
  const operation = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  const projectList = useWorkspace((state) => desktopId ? state.projects[desktopId] : undefined)
  const cachedRows = useWorkspace((state) => desktopId ? state.threads[desktopId] ?? EMPTY_ROWS : EMPTY_ROWS)
  const ready = !!desktopId && selected === desktopId && connected
  const terminal = useTerminalShareReceiver((state) => state.receiver)
  useEffect(() => {
    lifetime.current = new AbortController()
    return () => lifetime.current?.abort()
  }, [])
  useEffect(() => {
    const requestId = destination?.terminal
    if (requestId === undefined) return
    useTerminalShareReceiver.setState({ requestId })
    return () => useTerminalShareReceiver.setState({ requestId: undefined, receiver: null })
  }, [destination?.terminal])
  useEffect(() => {
    if (ready) void useWorkspace.getState().loadProjects(desktopId, { reuse: true })
  }, [ready, desktopId])
  useProjectTerminalSync(project)
  const rows = useVisibleWorkspaceThreads(project ? [
    ...cachedRows.filter((row) => row.projectId === project.id && row.targetId === project.targetId),
    ...(selected === desktopId && selectedProjectId === project.id && selectedTargetId === project.targetId ? currentThreads : [])
      .map((row) => ({ ...row, projectId: project.id, targetId: project.targetId })),
  ] : [], project ? [project] : [])
  const supportsImages = useApp((state) => {
    if (!destination || !isDestination(destination, state)) return false
    if (destination.terminal !== undefined) return terminal?.requestId === destination.terminal && terminal.images
    const key = sessionKey(destination.project.targetId, destination.agent)
    const models = state.models[key]?.models
    const view = destination.threadId ? state.sessions[key]?.state.threads[destination.threadId] : undefined
    const draft = destination.draftId ? state.localDrafts[destination.draftId] : undefined
    const model = prefsFor(state.modelPrefs, destination.agent, key, destination.threadId, models, view?.lastTurnConfig ?? view?.savedConfig)
    return resolveSelection(models ?? [], draft?.prefs ?? model).model?.imageInput !== false
  })

  const run = async (action: () => Promise<void>) => {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch {
      if (lifetime.current?.signal.aborted) return
      if (pendingCleanup.has(item.id)) setCleanupOnly(true)
      else setError(t('无法处理这次分享，请重试。'))
    } finally {
      operation.current = false
      if (!lifetime.current?.signal.aborted) setBusy(false)
    }
  }

  const chooseDesktop = (id: string) => {
    setError(undefined)
    setDesktopId(id)
    const state = useApp.getState()
    if (state.activeId !== id) void state.activate(id, 'workspace', { restore: false })
    else if (!state.eventsConnected) void state.retryRecovery()
  }

  const chooseProject = (value: Project) => {
    if (!desktopId || !ready) return
    setProject(value)
    setChoosingAgent(false)
    void useApp.getState().selectProject(value.id, workspaceProject(value, desktopId))
  }

  const open = (selectedAgent?: AgentKind, thread?: WorkspaceThread) => run(async () => {
    if (!project || !desktopId || !ready) return
    const signal = lifetime.current?.signal
    if (!selectedAgent) await useApp.getState().loadAgentSettings('reuse')
    const app = useApp.getState()
    if (signal?.aborted || app.activeId !== desktopId || !app.eventsConnected) return
    const agent = selectedAgent ?? singleConversationAgent(app, project.targetId)
    if (!agent) {
      setChoosingAgent(true)
      return
    }
    const settings = app.agentSettings
    const previous = useTerminalLaunch.getState().request
    let opened: boolean
    if (thread) opened = await openWorkspaceThread(thread, project)
    else if (newConversationRoute(settings, project.targetId, agent) === 'terminal') {
      launchTerminal(desktopId, project, newTerminalConversation(agent, mobileTerminalView(settings, project.targetId, agent)))
      opened = true
    } else opened = await app.openLocalDraft(agent, workspaceProject(project, desktopId), undefined, signal)
    if (signal?.aborted) return
    if (!opened) throw Error()
    const state = useApp.getState()
    const request = useTerminalLaunch.getState().request
    const next: Destination = { desktopId, project, agent, threadId: state.selectedThreadId, draftId: state.selectedLocalDraftId,
      ...(request && request !== previous ? { terminal: request.id } : {}) }
    if (!isDestination(next, state) || (next.terminal === undefined && thread &&
        (thread.localDraftId ? next.draftId !== thread.localDraftId : next.threadId !== thread.id))) throw Error()
    if (next.terminal === undefined && item.imageCount) await state.loadModels(project.targetId, agent)
    if (signal?.aborted || !isDestination(next, useApp.getState())) return
    setExceedsDraft(false)
    setDestination(next)
  })

  const remove = async () => {
    if (!await callDevice<boolean>('share.remove', { id: item.id })) throw Error()
    pendingCleanup.delete(item.id)
    onComplete()
  }

  const append = (textOnly: boolean) => run(async () => {
    if (pendingCleanup.has(item.id)) return remove()
    if (!destination || !isDestination(destination, useApp.getState())) throw Error()
    const payload = parseSharePayload(await callDevice('share.read', { id: item.id }), item.id)
    if (!payload || lifetime.current?.signal.aborted) throw Error()
    const state = useApp.getState()
    if (!isDestination(destination, state)) throw Error()
    const incoming = textOnly ? { text: payload.text, images: [] } : payload
    if (destination.terminal !== undefined) {
      const receiver = useTerminalShareReceiver.getState().receiver
      if (!receiver || receiver.requestId !== destination.terminal || !await receiver.append(incoming)) throw Error()
    } else {
      if (state.sending || (destination.draftId && state.localDrafts[destination.draftId]?.pending)) throw Error()
      const merged = mergeSharedDraft(state.draftText, state.draftImages, incoming)
      if (!merged) {
        setExceedsDraft(true)
        return
      }
      state.setDraftText(merged.text, merged.images)
    }
    pendingCleanup.add(item.id)
    await remove()
    toast(t('已加入草稿'), { tone: 'ok' })
  })

  if (cleanupOnly) return (
    <Dialog title={t('已加入草稿')} onClose={() => { if (!busy) onLater() }}>
      {busy ? <Loading /> : <Note message={t('暂存内容未清理。重试只会清理暂存，不会重复加入草稿。')} tone="warn" />}
      <Button variant="primary" disabled={busy} onClick={() => void run(remove)}>{t('重试清理')}</Button>
      <Button variant="ghost" disabled={busy} onClick={onLater}>{t('稍后处理')}</Button>
    </Dialog>
  )

  const messages = [...new Set(item.issues)].flatMap((issue) => {
    switch (issue) {
      case 'address': return [t('分享地址不受支持。')]
      case 'permission': return [t('来源应用没有授予图片读取权限。')]
      case 'size': return [t('图片超过大小限制。')]
      case 'format': return [t('图片格式不受支持或文件已损坏。')]
      case 'format_or_size': return [t('图片无法读取或压缩后仍超过大小限制。')]
      case 'text_size': return [t('分享文字超过长度限制。')]
      case 'count': return [t('一次最多分享 {max} 张图片。', { max: MAX_IMAGES })]
      case 'empty': return [t('没有可添加的分享内容。')]
      default: return []
    }
  })
  const valid = item.hasText || item.imageCount > 0
  const waitingTerminal = destination?.terminal !== undefined && destination.terminal !== terminal?.requestId
  const exceedsTerminal = destination?.terminal !== undefined && terminal?.requestId === destination.terminal &&
    (terminal.imageCount + item.imageCount > MAX_IMAGES || item.imageCount > terminal.maxUpload)
  const limitReached = exceedsDraft || exceedsTerminal
  const blockImages = item.imageCount > 0 && (!supportsImages || limitReached)

  return (
    <Dialog key={destination ? 'confirm' : 'choose'} title={t('分享到对话草稿')} placement="full"
      onClose={() => { if (!busy) void run(remove) }}>
      {messages.map((message) => <Note key={message} message={message} tone="warn" />)}
      {error && <Note message={error} tone="error" />}
      {busy && <Loading />}
      {!valid ? <Button onClick={() => void run(remove)} disabled={busy}>{t('关闭')}</Button>
        : destination ? <>
          <p className="py-2 text-sm text-qn-muted">{destination.project.name} · {agentLabel(destination.agent)}</p>
          {waitingTerminal ? <Loading text={t('正在打开对话…')} /> : <>
            {blockImages && <Note message={limitReached ? t('已有草稿和分享图片合计超过输入框限制。') : t('当前对话不支持添加分享图片。')} tone="warn" />}
            {(!blockImages || item.hasText) && <Button variant="primary" disabled={busy || !connected} onClick={() => void append(blockImages)}>
              {blockImages ? t('只加入文字') : t('加入草稿')}
            </Button>}
          </>}
          <Button variant="ghost" disabled={busy} onClick={() => setDestination(undefined)}>{t('更换对话')}</Button>
        </> : !connections.length ? <>
          <Note message={t('分享已暂存，请先配对电脑。')} />
          <Button variant="primary" disabled={busy} onClick={onPair}>{t('添加连接')}</Button>
        </> : !desktopId ? <>
          <h2 className="my-3 text-sm text-qn-muted">{t('选择电脑')}</h2>
          <div className="qn-sheet-options">{connections.map((conn) => <Button key={conn.id}
            onClick={() => chooseDesktop(conn.id)}>{conn.name || conn.desktopName}</Button>)}</div>
        </> : !ready ? <>
          <Note message={t('分享已暂存，连上电脑后继续。')} actionLabel={t('立即重连')} onAction={() => chooseDesktop(desktopId)} />
          <Button variant="ghost" onClick={() => setDesktopId(undefined)}>{t('更换电脑')}</Button>
        </> : !project ? <>
          <div className="flex items-center justify-between py-2">
            <h2 className="text-sm text-qn-muted">{t('选择对话项目')}</h2>
            <Button variant="ghost" onClick={() => setDesktopId(undefined)}>{t('更换电脑')}</Button>
          </div>
          {projectList?.loading && <Loading />}
          <div className="qn-sheet-options">{projectList?.items.map((value) => <Button key={`${value.targetId}:${value.id}`}
            onClick={() => chooseProject(value)}>{value.name}</Button>)}</div>
          {projectList?.loaded && !projectList.items.length && <Note message={t('没有匹配的项目。')} />}
          {projectList?.error && <Note message={t('读取项目失败')} actionLabel={t('重试')}
            onAction={() => void useWorkspace.getState().loadProjects(desktopId)} />}
        </> : <>
          <div className="flex items-center justify-between py-2">
            <h2 className="text-sm text-qn-muted">{project.name}</h2>
            <Button variant="ghost" disabled={busy} onClick={() => { setProject(undefined); setChoosingAgent(false) }}>{t('更换项目')}</Button>
          </div>
          {choosingAgent ? <div className="qn-sheet-options">
            {targetAgents({ agentSettings: settings }, project.targetId).map((agent) => <Button key={agent}
              disabled={busy || newConversationRoute(settings, project.targetId, agent) === 'unavailable'}
              onClick={() => void open(agent)}>{agentLabel(agent)}</Button>)}
            <Button variant="ghost" disabled={busy} onClick={() => setChoosingAgent(false)}>{t('选择已有对话')}</Button>
          </div> : <>
            <Button variant="primary" disabled={busy} onClick={() => void open()}>{t('新建对话')}</Button>
            {threadsLoading && <Loading />}
            <div className="qn-sheet-options mt-2">{rows.map((row) => <Button key={`${row.agent}:${row.id}`} disabled={busy}
              onClick={() => void open(row.agent, row)}>{row.title || t('未命名对话')} · {agentLabel(row.agent)}</Button>)}</div>
          </>}
        </>}
      <div className="my-3 flex flex-wrap gap-2">
        {valid && <Button variant="ghost" disabled={busy} onClick={onLater}>{t('稍后处理')}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void run(remove)}>{t('取消分享')}</Button>
      </div>
    </Dialog>
  )
}
