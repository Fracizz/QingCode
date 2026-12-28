import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  AGENT_CAPABILITIES, COMPACT_INSTRUCTIONS_LIMIT, chatCommandsForAgent, chatCommandUnavailable, claudeQuotaBlocked, codexQuotaBlocked,
  mergeSlashCommands, slashCommandCache, t, translateMessage, type ChatCommandId, type CodexRpcLike, type ItemView, type ThreadView,
} from '@qn/codex-client'
import type { AgentKind, Project } from '../../../shared/backendApi'
import { getAccessSelection } from '../features/access/accessModel'
import { openDraft } from '../features/terminal/dockState'
import { openListedThread } from '../features/terminal/openListedThread'
import type { SkillRef, SlashItem } from '../lib/attachments'
import { agentLabel } from '../lib/agents'
import { copyText } from '../lib/clipboard'
import { threadKey } from '../lib/threads'
import { currentThreads, useCodex } from '../store/codex'
import { useDock } from '../store/dock'
import { useProjects } from '../store/projects'
import { useCwdUntrusted } from '../store/projectTrust'
import { useRateLimits } from '../store/rateLimits'
import { useSkills } from '../store/skills'
import { useThreadPrefs } from '../store/threadPrefs'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { ContextCompactAction, ContextUsagePopover } from './ContextUsageDetails'
import { CodexThreadActions } from './CodexThreadActions'
import { RateLimitDetails } from './RateLimitBadge'
import { EmptyState, ErrorNote, Modal } from './ui'

export function useChatCommands({
  draftKey, currentTargetId, currentAgent, currentThreadId, currentCwd, project, sessionId,
  view, items, running, opened, skillKey, skillRpc, skillList, openingThread, sending,
  queued, compacting, compactionQueued, hasApprovals, sideKey, sideForked,
}: {
  draftKey: string
  currentTargetId: string | null
  currentAgent: AgentKind
  currentThreadId: string | null
  currentCwd: string | null
  project?: Project
  sessionId: string | null
  view?: ThreadView
  items: readonly ItemView[]
  running: boolean
  opened?: boolean
  skillKey: string | null
  skillRpc?: CodexRpcLike
  skillList?: { items: readonly (SlashItem & SkillRef)[] }
  openingThread: ReturnType<typeof useCodex.getState>['openingThread']
  sending: boolean
  queued: boolean
  compacting: boolean
  compactionQueued: boolean
  hasApprovals: boolean
  sideKey?: string
  sideForked?: boolean
}) {
  const interrupt = useCodex((s) => s.interrupt)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const draftRevision = useCodex((s) => s.access.draftRevision)
  const accessSupported = useCodex((s) => !!sessionId && s.sessions[sessionId]?.openedConfig?.accessModes === true)
  const rpc = useCodex((s) => sessionId ? s.sessions[sessionId]?.rpc : undefined)
  const targetReady = useTargets((state) => !!currentTargetId && state.states[currentTargetId]?.state === 'ready')
  const untrusted = useCwdUntrusted(currentTargetId, currentCwd)
  const [commandDialog, setCommandDialog] = useState<{ key: string; id: ChatCommandId } | null>(null)
  const [commandFeedback, setCommandFeedback] = useState<{ key: string; message: string } | null>(null)
  const [commandName, setCommandName] = useState('')
  const [commandPending, setCommandPending] = useState(false)
  const activeCommand = commandDialog?.key === draftKey ? commandDialog.id : null
  const commandMessage = commandFeedback?.key === draftKey ? commandFeedback.message : null
  const quota = useRateLimits((s) => {
    if (currentAgent === 'claude') return sessionId ? s.byAgent[sessionId]?.snapshot : null
    return currentAgent === 'codex' && currentTargetId ? s.byTarget[currentTargetId]?.snapshot : null
  })
  const loadSkills = useSkills((s) => s.load)
  const refreshBridgeSkills = currentAgent !== 'codex' && !running
  // pi 的技能要借运行中的会话进程读取，会话载入后再取一次。
  const loadedThreadId = view ? currentThreadId : null
  useEffect(() => {
    if (skillKey && skillRpc) void loadSkills(skillKey, currentCwd, skillRpc, refreshBridgeSkills)
  }, [skillKey, currentCwd, skillRpc, loadSkills, refreshBridgeSkills, loadedThreadId])

  const commandThreadId = AGENT_CAPABILITIES[currentAgent].commandList ? currentThreadId : null
  const commandPhase = !loadedThreadId ? 'opening' : running ? 'running' : 'idle'
  const nativeCommands = useSyncExternalStore(slashCommandCache.subscribe,
    () => commandThreadId && skillRpc ? slashCommandCache.items(skillRpc, commandThreadId) : undefined)
  const refreshCommands = () => {
    if (commandThreadId && skillRpc) void slashCommandCache.load(skillRpc, commandThreadId, commandPhase)
    // 刚加入的项目可能还在写入技能文件，每次打开菜单都重新扫描。
    if (skillKey && skillRpc) void loadSkills(skillKey, currentCwd, skillRpc, true)
  }
  useEffect(() => {
    if (commandThreadId && skillRpc) void slashCommandCache.load(skillRpc, commandThreadId, commandPhase, true)
  }, [commandThreadId, skillRpc, commandPhase])

  const threads = useCodex(currentThreads)
  const localTitle = useThreadPrefs((s) => currentTargetId && currentThreadId
    ? s.byTarget[currentTargetId]?.names[threadKey(currentAgent, currentThreadId)]
    : undefined)
  const latestReply = items.findLast((item) => item.kind === 'agent' && !item.streaming && item.text.trim())
  const quotaBlocked = currentAgent === 'claude' ? claudeQuotaBlocked(quota) : codexQuotaBlocked(quota)
  const compactBlocked = !currentThreadId || !opened || !view || openingThread ? t('请先打开对话')
    : compacting ? t('正在压缩对话…') : compactionQueued ? t('压缩已在排队')
    : quotaBlocked ? t('当前额度已用完') : null
  const compactWillQueue = running || sending || queued || hasApprovals
  const planBlocked = !opened || !currentTargetId ? t('请先连接当前 Agent')
    : sideKey && !currentThreadId ? t('请先打开对话')
    : untrusted ? t('项目未信任')
    : !accessSupported ? t('目标服务暂不支持当前访问模式，请升级目标服务后重试')
    : sending || compacting || openingThread ? t('请先等待当前操作结束') : null
  const localCommands = chatCommandsForAgent(currentAgent).filter(({ id }) => {
    if (!sideKey) return true
    // 侧聊与主聊同时打开，命令只操作当前输入框所属会话或共用工作区。
    if (id === 'goal') return sideForked
    return id !== 'new' && id !== 'resume' && id !== 'refresh' && id !== 'rename' && id !== 'fork' && id !== 'archive'
  })
  const threadActionBlocked = !opened || !targetReady || !rpc ? t('请先连接当前 Agent')
    : !view || openingThread ? t('请先打开对话') : null
  const commandReason = (id: ChatCommandId) => {
    if (id === 'model' && !opened) return t('请先连接当前 Agent')
    if (id === 'diff' && !currentCwd) return t('请先选择项目')
    return chatCommandUnavailable(id, {
      agent: currentAgent, thread: !!currentThreadId, running,
      busy: sending || compacting || !!openingThread || commandPending, compactBlocked, hasReply: !!latestReply, planBlocked,
      threadActionBlocked,
    })
  }
  const slashItems: SlashItem[] = [
    ...localCommands.map(({ id, name, description }) => ({
      id: name, name, description: id === 'refresh' ? t('刷新对话列表与技能') : description,
      kind: 'command' as const, reason: commandReason(id),
    })),
    ...mergeSlashCommands(currentAgent, nativeCommands ?? [], skillList?.items.map((item) => item.name)).map((command) => ({
      id: `native:${command.name}`, kind: 'native' as const, name: command.name, description: command.description,
      argumentHint: command.argumentHint, scope: t('Agent 命令'),
    })),
    ...(skillList?.items.filter(({ name }) => name !== 'plan' || !localCommands.some((command) => command.id === 'plan')) ?? []),
  ]
  const closeCommand = () => setCommandDialog(null)
  const showCommandMessage = (message: string) => setCommandFeedback({ key: draftKey, message })
  const showCommand = (id: ChatCommandId) => setCommandDialog({ key: draftKey, id })

  const runCommand = (name: string) => {
    const command = localCommands.find((entry) => entry.name === name)
    if (!command) return
    const { id } = command
    const blocked = commandReason(id)
    if (blocked) { showCommandMessage(blocked); return false }
    setCommandFeedback(null)
    switch (id) {
      case 'new': openDraft(); return
      case 'plan': {
        if (!currentTargetId) return false
        const address = { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId }
        const { setAccessMode } = useCodex.getState()
        if (sideKey) setAccessMode(address, draftRevision, 'plan', sideKey)
        else setAccessMode(address, draftRevision, 'plan')
        if (getAccessSelection(useCodex.getState().access, address) === 'plan') return true
        showCommandMessage(t('无法进入计划模式'))
        return false
      }
      case 'stop':
        if (sideKey) void useCodex.getState().interruptSide()
        else void interrupt()
        return
      case 'refresh':
        void refreshThreads()
        if (skillKey && skillRpc) void loadSkills(skillKey, currentCwd, skillRpc, true)
        return
      case 'diff': useDock.getState().showTool('git'); return
      case 'resume':
        if (project && project.targetId === currentTargetId && project.path === currentCwd) {
          useProjects.getState().setExpanded(project, true)
          useUi.getState().revealThreadList({ targetId: project.targetId, projectId: project.id, threadKey: null })
          return
        }
        break
      case 'rename':
        setCommandName(localTitle ?? threads.find((thread) => thread.agent === currentAgent && thread.id === currentThreadId)?.title ?? '')
        break
      case 'copy':
        if (latestReply?.kind === 'agent') void copyText(latestReply.text).then((ok) => showCommandMessage(ok ? t('已复制最近一条回复') : t('复制失败')))
        return
      case 'compact':
        if (AGENT_CAPABILITIES[currentAgent].compactInstructions && view?.compactInstructions) showCommand('context')
        else void confirmCommand('compact')
        return
    }
    showCommand(id)
  }

  async function confirmCommand(id: 'rename' | 'archive' | 'fork' | 'compact', instructions?: string) {
    if (!currentTargetId || !currentThreadId || commandReason(id)) return
    const name = commandName.trim()
    if (id === 'rename' && !name) return
    const state = useCodex.getState()
    setCommandPending(true)
    if (id === 'compact') closeCommand()
    try {
      if (id === 'compact') {
        if (sideKey) await state.compactConversation(instructions, sideKey)
        else if (instructions?.trim()) await state.compactConversation(instructions)
        else await state.compactConversation()
      } else {
        let ok: boolean
        if (id === 'archive') ok = await state.archiveThread(currentThreadId, currentAgent)
        else if (id === 'fork') ok = await state.forkThread(currentThreadId, currentAgent)
        else ok = await state.renameThread(currentThreadId, currentAgent, name)
        if (!ok) {
          const reason = useCodex.getState().error
          showCommandMessage(reason ? translateMessage(reason) : t('对话操作失败'))
          return
        }
        setCommandDialog((current) => current?.key === draftKey && current.id === id ? null : current)
      }
    } finally {
      setCommandPending(false)
    }
  }

  const threadAction = activeCommand === 'goal' && rpc && currentThreadId ? {
    rpc, threadId: currentThreadId, offline: !targetReady || !opened, untrusted,
    onClose: () => setCommandDialog((current) => current?.key === draftKey && current.id === 'goal' ? null : current),
  } : undefined
  return {
    currentThreadId, activeCommand, commandMessage, commandName, commandPending, setCommandName, compactBlocked, compactWillQueue,
    commandReason, localCommands, slashItems, closeCommand, showCommand, runCommand, confirmCommand, refreshCommands, threads, threadAction,
  }
}

export function ChatContextUsage({ commands, currentAgent, currentThreadId, compacting, view, rpc }: {
  commands: ReturnType<typeof useChatCommands>
  currentAgent: AgentKind
  currentThreadId: string | null
  compacting: boolean
  view?: ThreadView
  rpc?: CodexRpcLike
}) {
  const [instructions, setInstructions] = useState('')
  const { activeCommand, showCommand, closeCommand, compactBlocked, compactWillQueue, confirmCommand } = commands
  const open = activeCommand === 'context'
  const supportsInstructions = AGENT_CAPABILITIES[currentAgent].compactInstructions && view?.compactInstructions
  useEffect(() => { if (!open) setInstructions('') }, [open, currentThreadId])
  return (
    <ContextUsagePopover agent={currentAgent} thread={view} rpc={rpc} interactive={!!currentThreadId}
      open={open} onOpenChange={(value) => value ? showCommand('context') : closeCommand()}>
      {currentThreadId && (
        <ContextCompactAction blocked={compactBlocked} willQueue={compactWillQueue} compacting={compacting}
          onConfirm={() => void confirmCommand('compact', supportsInstructions ? instructions : undefined)}>
          {supportsInstructions && <textarea rows={1} className="qn-input qn-answer-field max-h-24 bg-qn-active min-w-0 flex-1 resize-none [field-sizing:content]"
            aria-label={t('压缩时保留的重点（选填）')} placeholder={t('保留重点（选填）')}
            value={instructions} maxLength={COMPACT_INSTRUCTIONS_LIMIT}
            disabled={!!compactBlocked} onChange={(event) => setInstructions(event.target.value)} />}
        </ContextCompactAction>
      )}
    </ContextUsagePopover>
  )
}

export function ChatCommandDialogs({ commands, currentTargetId, currentAgent, access }: {
  commands: ReturnType<typeof useChatCommands>
  currentTargetId: string | null
  currentAgent: AgentKind
  access?: { label: string; hint?: string }
}) {
  const { activeCommand, closeCommand, commandReason, confirmCommand, threads,
    commandName, commandMessage, commandPending, setCommandName } = commands
  return (
    <>
      {commands.threadAction && <CodexThreadActions {...commands.threadAction} />}
      {activeCommand === 'help' && <Modal title={t('对话命令')} onClose={closeCommand}>
        <ul className="space-y-2">{commands.localCommands.map(({ id, name, description }) => (
          <li key={name}><span className="font-medium">/{name}</span> <span className="text-qn-muted">{commandReason(id) ?? description}</span></li>
        ))}</ul>
      </Modal>}
      {activeCommand === 'status' && currentTargetId && <Modal title={t('用量详情')} onClose={closeCommand} width="max-w-md">
        <RateLimitDetails targetId={currentTargetId} agent={currentAgent} threadId={commands.currentThreadId} />
      </Modal>}
      {activeCommand === 'permissions' && <Modal title={t('对话访问权限')} onClose={closeCommand}>
        <p>{access?.label ?? t('Pi 不经审批直接执行工具')}</p>
        {access && <p className="text-qn-muted">{access.hint}</p>}
      </Modal>}
      {activeCommand === 'resume' && <Modal title={t('切换对话')} onClose={closeCommand}>
        {threads.length === 0 && <EmptyState>{t('当前目标暂无对话')}</EmptyState>}
        {threads.map((thread) => (
          <button type="button" key={threadKey(thread.agent, thread.id)} className="qn-button-subtle block w-full truncate text-left"
            onClick={() => { closeCommand(); openListedThread(thread) }}>
            {thread.title} · {agentLabel(thread.agent)}
          </button>
        ))}
      </Modal>}
      {(activeCommand === 'rename' || activeCommand === 'archive' || activeCommand === 'fork') && (
        <Modal title={activeCommand === 'rename' ? t('重命名对话') : activeCommand === 'archive' ? t('归档对话')
          : t('创建对话分支')} onClose={closeCommand}>
          <form onSubmit={(event) => { event.preventDefault(); void confirmCommand(activeCommand) }}>
            {activeCommand === 'rename'
              ? <input className="qn-input w-full" aria-label={t('对话名称')} value={commandName} onChange={(event) => setCommandName(event.target.value)} />
              : <p className="text-qn-muted">{activeCommand === 'archive' ? t('可在已归档对话中恢复。')
                : t('从当前对话复制上下文并打开新分支。')}</p>}
            {commandMessage && <ErrorNote message={commandMessage} variant="compact" className="mt-2" />}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={closeCommand}>{t('取消')}</button>
              <button type="submit" className={activeCommand === 'archive' ? 'qn-button qn-archive-action' : 'qn-button'}
                disabled={commandPending || (activeCommand === 'rename' && !commandName.trim())}>{t('确认')}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  )
}
