import { agentPresetModelAvailable, claudeQuotaBlocked, codexQuotaBlocked, openThreadHistory, projectPathKey, sendInput, startThread, t, translateMessage } from '@qn/codex-client'
import { agentLabel, sessionKey } from '../agents'
import { getGateway } from '../client'
import { overridesFor, resolveSelection } from '../models'
import { NativeRequestError } from '../native'
import { mobileTurnFits, queuedInput, relayRequest } from '../queuedSends'
import { errorCode, isRecord, makeId, parseProjects } from '../state'
import type { AgentKind, Connection } from '../types'
import type { LocalConversationDraft, PendingDraftSend } from '../offlineDrafts'
import type { AgentSession, AppState } from '../store'
import { activeConnection, mobileTurnAccess } from './chatState'

type DraftDeliveryContext = {
  get: () => AppState
  desktopEpoch: () => number
  inBackground: () => boolean
  agentsForTarget: (state: AppState, targetId: string) => readonly AgentKind[]
  setPendingDraft: (item: LocalConversationDraft, value: PendingDraftSend) => Promise<void>
  rememberCreatedThread: (session: AgentSession, threadId: string) => void
  completeLocalDraft: (item: LocalConversationDraft, pending: PendingDraftSend, threadId: string, epoch: number) => Promise<void>
}

const draftReplyResult = (reply: unknown) => {
  if (isRecord(reply) && isRecord(reply.error)) {
    throw new NativeRequestError(translateMessage(typeof reply.error.message === 'string' ? reply.error.message : t('发送失败')), 'operation_rejected')
  }
  if (!isRecord(reply) || !isRecord(reply.result)) throw new NativeRequestError(t('发送结果待核对'), 'operation_unknown')
  return reply.result
}

const rawDraftReply = async (conn: Connection, method: 'codex.send' | 'mobile.turn.start', params: Record<string, unknown>) => {
  const response: unknown = await getGateway().rpc(conn, method, { ...params, replyViaHttp: true })
  return draftReplyResult(isRecord(response) ? response.reply : undefined)
}

const draftReceipt = async (conn: Connection, operationId: string) => {
  const result: unknown = await getGateway().rpc(conn, 'mobile.operation.get', { operationId })
  if (isRecord(result)) {
    if (result.state === 'confirmed') return draftReplyResult(result.reply)
    if (result.state === 'missing') return undefined
    if (result.state === 'pending') throw new NativeRequestError(t('正在提交首条消息'), 'operation_pending')
  }
  throw new NativeRequestError(t('发送结果待核对'), 'operation_unknown')
}

export function createLocalDraftDelivery({
  get, desktopEpoch, inBackground, agentsForTarget, setPendingDraft, rememberCreatedThread, completeLocalDraft,
}: DraftDeliveryContext) {
  return async (id: string): Promise<void> => {
    const initial = get()
    const conn = activeConnection(initial)
    let item = initial.localDrafts[id]
    let pending = item?.pending
    if (!conn || !item || !pending || conn.id !== item.desktopId || conn.fp !== item.fp) return
    const epoch = desktopEpoch()
    const project = item.project
    const agent = item.agent
    const targetId = project.targetId
    const connected = () => {
      if (epoch !== desktopEpoch() || !get().eventsConnected || get().needsRepair[conn.id] ||
        inBackground() || !get().localDrafts[id]?.pending) {
        throw new NativeRequestError(t('事件连接已断开'), 'disconnected')
      }
    }
    const update = async (value: PendingDraftSend): Promise<void> => {
      await setPendingDraft(item!, value)
      const latest = get().localDrafts[id]
      if (latest?.pending !== value) throw new NativeRequestError(t('消息已取消发送'), 'cancelled')
      item = latest
      pending = value
    }
    const uncertain = () => new NativeRequestError(t('发送结果待核对'), 'operation_unknown')
    // 重新配对会更换网关的设备记录。新记录找不到旧回执并不能证明旧操作未派发。
    if (pending.pairingId !== conn.pairingId) throw uncertain()
    connected()
    const inSavedHistory = async (threadId: string, messageId: string): Promise<boolean> => {
      const isCurrent = () => epoch === desktopEpoch() && get().eventsConnected && activeConnection(get()) === conn &&
        get().localDrafts[id]?.pending === pending
      if (!await get().ensureOpen(targetId, agent, { waitFor: 'agent' }) || !isCurrent()) return false
      const session = get().sessions[sessionKey(targetId, agent)]
      if (!session?.opened) return false
      // Claude/pi 的轮次开始事件可以先出现，只有已结束轮次里同一消息 ID 才能作为历史证据。
      const { thread } = await openThreadHistory(session.rpc, threadId, 'read', isCurrent)
      return isCurrent() && thread.turns.some((turn) => turn.status !== 'inProgress' && turn.items.some((entry) =>
        entry.type === 'userMessage' && (entry.clientId === messageId || entry.id === messageId)))
    }
    if (pending.error || pending.sendAttempt?.via === 'legacy') {
      // 重新进入已暂停的草稿只核对原操作，避免因缺少回包再提交同一条消息。
      if (pending.threadId && pending.sendAttempt) {
        const receipt = pending.sendAttempt.via === 'tracked' && await draftReceipt(conn, pending.sendId).catch(() => undefined)
        if (receipt || await inSavedHistory(pending.threadId, pending.sendId)) {
          connected()
          await completeLocalDraft(item, pending, pending.threadId, epoch)
          return
        }
      }
      if (!pending.error) throw uncertain()
      return
    }
    if (!pending.threadId && pending.createAttempt === 'legacy') throw uncertain()
    // 已经开始派发的步骤先核对网关回执，项目和权限的变化不会挡住确认已发送的消息。
    if (pending.threadId && pending.sendAttempt?.via === 'tracked') {
      const { threadId, sendId } = pending
      const confirmed = await draftReceipt(conn, sendId).catch(async (error: unknown) => {
        if (errorCode(error) === 'operation_unknown' && await inSavedHistory(threadId, sendId)) return true
        throw error
      })
      if (confirmed) {
        await completeLocalDraft(item, pending, threadId, epoch)
        return
      }
    }
    if (!pending.threadId && pending.createAttempt === 'tracked') {
      const recorded = await draftReceipt(conn, pending.createId)
      if (recorded) {
        const thread = recorded.thread
        if (!isRecord(thread) || typeof thread.id !== 'string' || !thread.id) throw uncertain()
        await update({ ...pending, threadId: thread.id })
      }
    }
    await get().loadAgentSettings('reuse')
    connected()
    const state = get()
    const tracked = state.agentSettings?.operationReceipts === true
    if (!state.agentSettings && !state.legacyAgentSettings) throw new NativeRequestError(t('正在恢复电脑连接'), 'network')
    if (!tracked && (pending.createAttempt === 'tracked' || pending.sendAttempt?.via === 'tracked')) throw uncertain()
    if (tracked && pending.createAttempt === 'legacy') throw uncertain()
    if (!agentsForTarget(state, targetId).includes(agent)) throw new Error(t('{agent} 已在电脑设置中关闭', { agent: agentLabel(agent) }))
    const projects = parseProjects(await getGateway().rpc(conn, 'projects.list', { targetId }))
    connected()
    const currentProject = projects.find((value) => value.targetId === targetId && value.id === project.id &&
      projectPathKey(value.path) === projectPathKey(project.path))
    if (!currentProject) throw new Error(t('原项目已经删除或路径已修改，消息已保留'))
    const selection = item.access ?? item.preset?.accessMode
    if (selection && selection !== 'default' && selection !== 'inherit' && currentProject.trusted !== true) throw new Error(t('请先信任项目再应用此预设'))
    const ready = await get().ensureOpen(targetId, agent, { waitFor: 'replay' })
    connected()
    const session = get().sessions[sessionKey(targetId, agent)]
    if (!session?.opened || !ready) {
      throw new NativeRequestError(session?.openError ?? t('{agent} 未就绪', { agent: agentLabel(agent) }), session?.openErrorCode ?? 'timeout')
    }
    if (selection && selection !== 'default' && selection !== 'inherit' && !session.accessSupported) throw new Error(t('当前目标不支持预设中的访问模式'))
    if (pending.prefs.model || pending.prefs.effort || pending.prefs.serviceTier || pending.attachments.length) await get().loadModels(targetId, agent)
    connected()
    const latestState = get()
    const models = latestState.models[session.key]?.models ?? []
    if (item.preset && !item.prefs && !agentPresetModelAvailable(item.preset, models)) throw new Error(t('此目标没有预设中的模型或推理强度'))
    if (pending.attachments.some(({ type }) => type === 'image') && resolveSelection(models, pending.prefs).model?.imageInput === false) {
      throw new Error(t('当前模型不支持此图片附件，或附件类型无效'))
    }
    if (agent === 'claude' && claudeQuotaBlocked(latestState.claudeRateLimits[targetId]) ||
        agent === 'codex' && codexQuotaBlocked(latestState.rateLimits[targetId]?.snapshot)) throw new Error(t('当前额度已用完'))
    const input = queuedInput(agent, pending)
    const overrides = pending.sendAttempt?.overrides ?? overridesFor(agent, models, pending.prefs)
    const access = pending.sendAttempt?.access ?? mobileTurnAccess({ ...latestState, projects: [currentProject], selectedTargetId: targetId,
      selectedProjectId: project.id, selectedThreadId: null }, agent, currentProject.trusted === false ? 'default' : selection)
    if (!mobileTurnFits(targetId, agent, pending.threadId ?? null, input, overrides, undefined, access)) {
      throw new Error(t('消息和附件合计超过 1 MiB，请移除部分内容后再发送'))
    }
    let threadId = pending.threadId
    if (!threadId) {
      if (!pending.createAttempt) await update({ ...pending, createAttempt: tracked ? 'tracked' : 'legacy' })
      connected()
      const thread = tracked
        ? (await rawDraftReply(conn, 'codex.send', { agent, targetId, projectId: project.id, operationId: pending.createId,
          msg: { method: 'thread/start', id: makeId(), params: { cwd: project.path } } })).thread
        : (await startThread(session.rpc, { cwd: project.path })).thread
      if (!isRecord(thread) || typeof thread.id !== 'string' || !thread.id) throw uncertain()
      threadId = thread.id
      await update({ ...pending, threadId })
      if (epoch === desktopEpoch()) rememberCreatedThread(session, threadId)
    }
    connected()
    const markSendAttempt = () => pending!.sendAttempt ? Promise.resolve()
      : update({ ...pending!, sendAttempt: { via: tracked ? 'tracked' : 'legacy', overrides, access } })
    if (tracked) {
      const request = relayRequest(targetId, threadId, agent, { ...pending, overrides }, access, !!session.accessSupported, pending.sendId)
      const params = { ...request.params, projectId: project.id, operationId: pending.sendId, creationOperationId: pending.createId,
        msg: { ...request.params.msg, id: makeId() } }
      if (new TextEncoder().encode(JSON.stringify({ method: request.method, params: { ...params, replyViaHttp: true } })).length > 1_048_576) {
        throw new Error(t('消息和附件合计超过 1 MiB，请移除部分内容后再发送'))
      }
      await markSendAttempt()
      connected()
      await rawDraftReply(conn, request.method, params)
    } else {
      await markSendAttempt()
      connected()
      if (access.accessMode !== 'default' || access.inheritAccess !== undefined) {
        const params = { threadId, input, clientUserMessageId: pending.sendId, ...overrides, mobileAccessMode: access,
          ...(pending.skipTranslation && { qingcodeSkipTranslation: true }) }
        await session.rpc.request('turn/start', params)
      } else await sendInput(session.rpc, threadId, input, overrides, pending.sendId, pending.skipTranslation)
    }
    await completeLocalDraft(item, pending, threadId, epoch)
  }
}
