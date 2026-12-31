import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPathUntrusted, legacyGlobalAccessMode, projectPathKey, turnAccessOverride, turnReceiptObserver } from '@qn/codex-client'
import { DEFAULT_AGENT_CONVERSATION_MODES, agentInteractionFields, isAgentKind, isJsonRpcRequest, isJsonRpcResponse, isMobileFileMethod, isMobileTerminalMethod, remoteAgentReply, usesMobileAgentHttpReply, type AgentReplayCursor, type AgentReplayPage, type JsonRpcId, type JsonRpcResponse } from '@qn/protocol'
import { parseMobileLinkDrop, type MobileLinkDrop } from '@qn/protocol'
import type { BackendMethod } from '../../shared/backendApi'
import type { MobileRecoveryPhase } from '../diagnostics'
import { redactToken } from '../remoteCommands'
import { scopedThreadParams } from '../threadToolAccess'
import { RouterError, toWireError, type CodexReplyRoute } from '../router'
import { eventClientId, replayStreamKey, type MobileEventStreams } from './gatewayEvents'
import { HttpGatewayError, isHubRequest, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { checkRpcWhitelist, forwardRpcParams, injectAgentPath, isMobileAgentEvent, isRecord, mobileAgentsFromSettings, mobileGlobalAccessModes, mobileTurnParams, type JsonRecord } from './gatewayPolicy'
import { openMobileHistory } from './history'
import { mobileOperationKey, operationId, type MobileOperationReceipts } from './operationReceipts'
import type { DeviceStore } from './pairing'
import { mobileProjectFiles, mobileProjectPreview, mobileSandboxImage } from './projectAccess'
import { MobileQueueRelay, parseRelayPut, type RelayRequest } from './queue'
import { ReplayBacklog } from './replayBacklog'
import { MobilePreviews } from './preview'
import type { MobileTerminals } from './terminals'

export type RouterGateway = {
  invoke(method: string, params: unknown, route?: CodexReplyRoute): Promise<unknown>
  onEmit(listener: (name: string, payload: unknown) => void): () => void
  logMobileRecovery?(phase: MobileRecoveryPhase, elapsedMs: number, errorCode?: string): void
  logMobileLinkDrop?(drop: MobileLinkDrop): void
}

function operationReply(method: string, value: unknown): JsonRpcResponse {
  if (isJsonRpcResponse(value)) {
    if ('error' in value) {
      // 持久回执只留错误码和操作结果，避免把 Agent 回报的输入、路径或诊断详情写入磁盘。
      return { id: value.id, error: { code: value.error.code, message: method === 'thread/start'
        ? 'Agent 未能创建对话，请核对原项目' : 'Agent 未能确认首条消息，请核对原对话' } }
    }
    if (isRecord(value.result)) {
      const { thread, turn } = value.result
      if (method === 'thread/start' && isRecord(thread) && typeof thread.id === 'string' && thread.id) {
        return { id: value.id, result: { thread: { id: thread.id, ...(typeof thread.cwd === 'string' ? { cwd: thread.cwd } : {}) } } }
      }
      if (method === 'turn/start' && isRecord(turn) && typeof turn.id === 'string' && turn.id &&
          typeof turn.status === 'string' && ['completed', 'interrupted', 'failed', 'inProgress'].includes(turn.status)) {
        return { id: value.id, result: { turn: { id: turn.id, status: turn.status } } }
      }
    }
  }
  throw new RouterError('protocol', '待发操作响应无效')
}

/** 已配对手机免扫码加入账户。节点网关不提供。 */
export type MobileAccountEnroll = (input: { deviceId: string; name: string; publicKey: string; accountId?: string }) => Promise<unknown>

interface MobileRpcOptions {
  router: RouterGateway
  devices: Pick<DeviceStore, 'isPaired'>
  events: MobileEventStreams
  terminals: MobileTerminals
  maxBodyBytes: number
  operations?: MobileOperationReceipts
  accountEnroll?: MobileAccountEnroll
}

export class MobileRpc {
  private readonly lastLinkReport = new Map<string, number>()
  private readonly preloads = new Map<string, { id: string; controller: AbortController }>()
  private readonly receipts = new Set<(targetId: string, agent: unknown, msg: unknown) => void>()
  private readonly approvals = new Map<string, Map<JsonRpcId, readonly string[]>>()
  private readonly replays = new Map<string, { sinceSeq: number; result: Promise<unknown>; signal: AbortSignal | undefined }>()
  private readonly queue = new MobileQueueRelay({
    send: (request, signal) => this.relaySend(request, signal),
    notify: (deviceId, update) => this.options.events.broadcast({ name: 'mobile.queue', payload: update }, deviceId),
  })

  readonly previews: MobilePreviews

  constructor(private readonly options: MobileRpcOptions) {
    this.previews = new MobilePreviews((method, params) => options.router.invoke(method, params),
      (owner) => options.terminals.terminalEnabled && options.devices.isPaired(owner))
  }

  observeRouterEvent(name: string, payload: unknown): void {
    if (name === 'browserPreview.closed' && isRecord(payload) && typeof payload.id === 'string') {
      this.previews.clear(undefined, payload.id)
    }
    // 代发队列靠轮次事件判断何时续发；点对点回复（seq 为 null）不是轮次通知。
    if (name === 'codex.recv' && isRecord(payload) && typeof payload.seq === 'number' && typeof payload.targetId === 'string') {
      for (const receive of this.receipts) receive(payload.targetId, payload.agent ?? 'codex', payload.msg)
      this.queue.onNotification(payload.targetId, payload.agent, payload.msg, payload.seq)
      this.observeApproval(payload.targetId, payload.agent, payload.msg)
    }
    if (name === 'target.state' && isRecord(payload) && typeof payload.id === 'string') {
      this.queue.setTargetAvailable(payload.id, payload.state === 'ready')
    }
    if (name === 'server.evt') {
      if (isRecord(payload) && typeof payload.targetId === 'string') {
        if (payload.name === 'server.restarted') {
          for (const agent of ['codex', 'claude', 'pi'] as const) {
            this.queue.interruptAgent(payload.targetId, agent)
            this.approvals.delete(replayStreamKey(payload.targetId, agent))
          }
          this.queue.clearObservedTurns(payload.targetId)
        }
        if (payload.name === 'codex.exited') {
          const body = isRecord(payload.payload) ? payload.payload : null
          const agent = isAgentKind(body?.agent) ? body.agent : 'codex'
          this.queue.interruptAgent(payload.targetId, agent)
          this.approvals.delete(replayStreamKey(payload.targetId, agent))
        }
      }
    }
  }

  private observeApproval(targetId: string, agent: unknown, msg: unknown): void {
    const key = replayStreamKey(targetId, agent)
    if (isJsonRpcRequest(msg)) {
      const fields = agentInteractionFields(msg.method)
      if (!fields) return
      const pending = this.approvals.get(key) ?? new Map<JsonRpcId, readonly string[]>()
      pending.set(msg.id, fields)
      this.approvals.set(key, pending)
    } else if (isRecord(msg) && msg.method === 'serverRequest/resolved' && isRecord(msg.params)) {
      const id = msg.params.requestId ?? msg.params.id
      if (typeof id === 'string' || typeof id === 'number') this.approvals.get(key)?.delete(id)
    }
  }

  private async attach(deviceId: string, eventClient: string | undefined, params: JsonRecord): Promise<unknown> {
    const { targetId } = params
    const inner = isRecord(params.params) ? params.params : {}
    const { sinceSeq } = inner
    const agent = inner.agent ?? 'codex'
    if (typeof targetId !== 'string' || !targetId || typeof sinceSeq !== 'number' || !Number.isFinite(sinceSeq) || !isAgentKind(agent)) {
      throw new RouterError('invalid_params', '缺少目标、Agent 或事件游标')
    }
    const key = JSON.stringify([deviceId, eventClient, targetId, agent])
    const stream = this.options.events.streamSignal(deviceId, eventClient)
    if (eventClient && !stream) throw new RouterError('disconnected', '事件连接已断开')
    const previous = this.replays.get(key)
    if (previous && previous.signal === stream) {
      if (previous.sinceSeq === sinceSeq) return previous.result
      await previous.result.catch(() => undefined)
      return this.attach(deviceId, eventClient, params)
    }
    const result = this.options.events.replay(deviceId, eventClient, targetId, agent, async (send, signal) => {
      let cursor: AgentReplayCursor | null = { sinceSeq: Math.floor(sinceSeq) }
      let instance: string | undefined
      let lastSeq = 0
      let truncated = false
      let accessModes = false
      let backgroundTaskSnapshot: AgentReplayPage['backgroundTaskSnapshot']
      let pendingInteractionIds: AgentReplayPage['pendingInteractionIds']
      const replayedApprovals = new Set<number>()
      // 先收齐再发：积压很大时整段补发会在慢网上拖到超时，且内容随后还要补读历史。
      const backlog = new ReplayBacklog()
      do {
        signal.throwIfAborted()
        const request: AgentReplayCursor = cursor
        let value: unknown
        try {
          value = await this.options.router.invoke('server.req', { targetId, method: 'codex.replay', params: { agent, ...request } })
        } catch (error) {
          if (request.throughSeq === undefined && ['method', 'unknown_method', 'method_not_found'].includes(String(toWireError(error).code))) return null
          throw error
        }
        signal.throwIfAborted()
        if (!isRecord(value) || !Array.isArray(value.events) || typeof value.lastSeq !== 'number' || !('next' in value)) {
          if (request.throughSeq === undefined) return null
          throw new RouterError('protocol', '事件回放响应无效')
        }
        const page = value as AgentReplayPage
        if (request.throughSeq === undefined) instance = page.instance
        else if (page.instance !== instance) throw new RouterError('disconnected', '事件回放期间目标已重启')
        lastSeq = page.lastSeq
        truncated ||= page.truncated
        // 缓冲已有缺口，手机必定补读历史，不必再补发正文。
        if (truncated) backlog.compact()
        accessModes = page.accessModes
        if (request.throughSeq === undefined) {
          backgroundTaskSnapshot = page.backgroundTaskSnapshot
          pendingInteractionIds = page.pendingInteractionIds
        }
        for (const { seq, msg } of page.events) {
          if (!isMobileAgentEvent(msg)) continue
          // 末页补发的未决请求可能已在前页出现。按事件序号去重，保留游标之前的审批。
          if (isJsonRpcRequest(msg)) {
            if (replayedApprovals.has(seq)) continue
            replayedApprovals.add(seq)
          }
          this.observeApproval(targetId, agent, msg)
          backlog.push({ seq, msg })
        }
        cursor = page.next
        if (cursor && cursor.sinceSeq === request.sinceSeq && cursor.approvalsAfter === request.approvalsAfter) {
          throw new RouterError('protocol', '事件回放游标未前进')
        }
      } while (cursor)
      truncated ||= backlog.compacted
      for (const { seq, msg } of backlog.events()) {
        await send({ name: 'codex.recv', payload: { targetId, agent, seq, msg, replay: true } })
      }
      if (backgroundTaskSnapshot) {
        await send({ name: 'codex.recv', payload: {
          targetId, agent, seq: null, msg: backgroundTaskSnapshot, replay: true, backgroundTaskSeq: lastSeq,
        } })
      }
      return { lastSeq, truncated, accessModes, isolatedReplay: true, pendingInteractionIds, instance, sinceSeq }
    }).then((value) => value ?? this.options.router.invoke('server.req', params))
      .finally(() => { if (this.replays.get(key)?.result === result) this.replays.delete(key) })
    this.replays.set(key, { sinceSeq, result, signal: stream })
    return result
  }

  revokeDevice(deviceId: string): void {
    this.options.events.traffic.clear(deviceId)
    this.previews.clear(deviceId)
    this.queue.revokeDevice(deviceId)
  }

  clear(): void {
    this.options.events.traffic.clear()
    this.previews.clear()
    this.queue.clear()
    this.approvals.clear()
  }

  async handle(req: IncomingMessage, res: ServerResponse, deviceId: string, browser = false): Promise<void> {
    let received = 0
    const body = await readJsonBody(req, this.options.maxBodyBytes, (bytes) => { received = bytes })
    if (!isRecord(body)) throw new HttpGatewayError(400, 'invalid_params', 'RPC 请求格式不正确')
    const allowed = checkRpcWhitelist(body.method, body.params, body.agent)
    if (!allowed.ok) {
      const status = allowed.code === 'forbidden' ? 403 : 400
      return sendError(res, status, allowed.code, allowed.message)
    }
    const { method } = allowed
    const traffic = this.options.events.traffic
    if (method === 'mobile.traffic') return sendJson(res, 200, traffic.read(deviceId))
    const thumbnail = method === 'mobile.image.preview' && isRecord(body.params) && body.params.thumbnail === true
    traffic.track(deviceId, res, isHubRequest(req), thumbnail ? 'mobile.image.thumbnail' : method, received)
    let params = forwardRpcParams(body, method)
    const phase = method === 'mobile.history.open' || method === 'mobile.history.read' ? method
      : method === 'server.req' && isRecord(params) && (params.method === 'codex.open' || params.method === 'codex.attach') ? params.method
      : undefined
    const started = phase ? performance.now() : undefined
    let recoveryError: string | undefined
    try {
      if (method === 'server.req' && isRecord(params) && (params.method === 'codex.open' || params.method === 'agent.authStatus')) {
        params = injectAgentPath(params, await this.readSettings())
      }
      const invoke = (name: string, value: unknown) => this.options.router.invoke(name, value)
      if (method === 'server.req' && isRecord(params) && params.method === 'codex.status' &&
          isRecord(params.params) && params.params.chatActivity && !this.options.terminals.terminalEnabled) {
        params = { ...params, params: { ...params.params, chatActivity: 'structured' } }
      }
      if (method === 'mobile.preview') {
        return sendJson(res, 200, await this.previews.run(deviceId, browser, params))
      }
      if (method === 'mobile.linkDrop') {
        const drop = parseMobileLinkDrop(params)
        if (!drop) throw new RouterError('invalid_params', '连接日志参数无效')
        const now = Date.now()
        const last = this.lastLinkReport.get(deviceId)
        if (last === undefined || now - last >= 5_000) {
          if (this.lastLinkReport.size >= 512) this.lastLinkReport.clear()
          this.lastLinkReport.set(deviceId, now)
          this.options.router.logMobileLinkDrop?.(drop)
        }
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'mobile.agents') {
        const settings = await this.readSettings()
        mobileGlobalAccessModes(settings)
        return sendJson(res, 200, { ...mobileAgentsFromSettings(settings), fastHistoryOpen: true, fastHistoryRead: true, historyPreload: true, backgroundQueue: true, queueStatus: true,
          ...(this.options.operations ? { operationReceipts: true } : {}),
          queueSession: this.queue.sessionFor(deviceId), agentAuthRuntimeIds: true, projectTrustOnAdd: true, projectTrustOnEdit: true,
          // 网关支持终端对话模式（mobile.term.open 带 agent、接管同项目 Agent 终端、上传）。
          webPreview: true, agentTerminals: true, terminalChatDiscovery: true, terminalForkFromReply: true, conversationDefaults: DEFAULT_AGENT_CONVERSATION_MODES, terminalEnabled: this.options.terminals.terminalEnabled })
      }
      if (method === 'mobile.account.enroll') {
        // 浏览器不能妥善保存账户私钥，只有 App 可以加入。
        if (!this.options.accountEnroll || browser) throw new RouterError('unknown_method', '电脑不支持从这里加入账户')
        const input = isRecord(params) ? params : {}
        const { name, publicKey, accountId } = input
        if (typeof name !== 'string' || typeof publicKey !== 'string' || publicKey.length > 1024 ||
            (accountId !== undefined && typeof accountId !== 'string')) throw new RouterError('invalid_params', '参数无效')
        if (!this.options.devices.isPaired(deviceId)) return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
        return sendJson(res, 200, await this.options.accountEnroll({
          deviceId, name, publicKey, ...(accountId === undefined ? {} : { accountId }),
        }))
      }
      if (method === 'mobile.operation.get') {
        if (!this.options.operations) throw new RouterError('unknown_method', '电脑暂不支持待发操作回执')
        if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
        const receipt = await this.options.operations.get(deviceId, operationId(isRecord(params) ? params.operationId : null))
        if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
        return sendJson(res, 200, receipt)
      }
      if (method === 'mobile.queue.put') {
        const put = parseRelayPut(params)
        if (!put) throw new RouterError('invalid_params', '排队消息参数无效')
        const request = put.item.request
        const allowed = checkRpcWhitelist(request.method, { ...request.params, msg: { ...request.params.msg, id: put.item.id } })
        if (!allowed.ok) throw new RouterError(allowed.code, allowed.message)
        // 请求体读取期间设备也可能被撤销。入队前重新核对配对状态。
        if (!this.options.devices.isPaired(deviceId)) {
          return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
        }
        const session = this.readQueueSession(params)
        if (!this.queue.put(deviceId, put.address, put.item, put.running, put.activeTurnId, session)) {
          throw new RouterError('queue_session_changed', '上次发送结果未确认，请核对对话后再继续')
        }
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'mobile.queue.status') {
        const session = this.readQueueSession(params)
        if (!session) throw new RouterError('invalid_params', '排队消息参数无效')
        if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
        const queues = this.queue.status(deviceId, session)
        if (!queues) throw new RouterError('queue_session_changed', '上次发送结果未确认，请核对对话后再继续')
        return sendJson(res, 200, { queues })
      }
      if (method === 'mobile.queue.take') {
        const session = this.readQueueSession(params)
        if (!session) return sendJson(res, 200, { queues: await this.queue.take(deviceId) })
        const receipt = this.queue.takeSession(deviceId, session)
        if (!receipt) throw new RouterError('queue_session_changed', '上次发送结果未确认，请核对对话后再继续')
        return sendJson(res, 200, await receipt)
      }
      if (method === 'mobile.queue.ack') {
        const session = this.readQueueSession(params)
        if (!session) throw new RouterError('invalid_params', '排队消息参数无效')
        this.queue.acknowledge(deviceId, session)
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'mobile.history.cancel') {
        const active = this.preloads.get(deviceId)
        if (active && isRecord(params) && params.preloadId === active.id) active.controller.abort()
        return sendJson(res, 200, {})
      }
      if (method === 'mobile.history.open' || method === 'mobile.history.read') {
        if (!isRecord(params) || typeof params.targetId !== 'string' || !params.targetId ||
            typeof params.threadId !== 'string' || !params.threadId || !isAgentKind(params.agent)) {
          throw new RouterError('invalid_params', '缺少目标、Agent 或对话 ID')
        }
        const lifetime = new AbortController()
        const close = () => lifetime.abort()
        if (res.destroyed) return
        if (params.preloadId !== undefined) {
          if (method !== 'mobile.history.read' || params.agent === 'pi' || typeof params.preloadId !== 'string' ||
              !/^[\w-]{1,80}$/.test(params.preloadId)) throw new RouterError('invalid_params', 'Invalid preload')
          this.preloads.get(deviceId)?.controller.abort()
          this.preloads.set(deviceId, { id: params.preloadId, controller: lifetime })
        }
        res.once('close', close)
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)])
          const history = await openMobileHistory({ targetId: params.targetId, agent: params.agent, threadId: params.threadId },
            (value, route) => this.options.router.invoke('codex.send', value, route), signal, method === 'mobile.history.read' ? 'read' : 'resume')
          return sendJson(res, 200, history)
        } finally {
          if (this.preloads.get(deviceId)?.controller === lifetime) this.preloads.delete(deviceId)
          res.off('close', close)
        }
      }
      if (method === 'codex.send' || method === 'mobile.turn.start') {
        if (isRecord(params) && Object.hasOwn(params, 'operationId')) {
          const reply = await this.dispatchOperation(deviceId, method, params)
          if (res.destroyed) return
          return sendJson(res, 200, { reply })
        }
        if (isRecord(params) && isJsonRpcResponse(params.msg)) params = this.approvalParams(params, params.msg)
        params = await this.turnParams(method, params)
        if (res.destroyed) return
        if (!this.options.devices.isPaired(deviceId)) {
          return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
        }
        if (isRecord(body.params) && body.params.replyViaHttp === true && isRecord(params) && isJsonRpcRequest(params.msg) &&
            usesMobileAgentHttpReply(params.msg.method)) {
          return sendJson(res, 200, { reply: await this.invokeAgentRequest(res, params, params.msg.method) })
        }
        const result = await this.invokeCodex(deviceId, params)
        return sendJson(res, 200, result ?? null)
      }
      if ((method === 'mobile.projects.add' || (method === 'mobile.projects.manage' && isRecord(params) && params.action === 'trust')) &&
          !this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
      if (method === 'projects.save' && isRecord(params)) {
        // 兼容旧客户端和访问记录，信任选择只通过新增项目的专用入口提交。
        const { targetId, path, name } = params
        // 只有明确重新添加目录才恢复显示，打开对话时的访问记录不改变可见性。
        params = { targetId, path, name, ...(params.hidden === false ? { hidden: false } : {}) }
      }
      if (method === 'server.req' && isRecord(params) &&
        (params.method === 'thread.search' || params.method === 'thread.search.cancel')) {
        const args = params.params
        if (!isRecord(args) || typeof args.searchId !== 'string' || !/^[\w-]{1,64}$/.test(args.searchId)) {
          throw new RouterError('invalid_params', 'Invalid search ID')
        }
        const searchId = createHash('sha256').update(JSON.stringify([deviceId, params.targetId, args.searchId])).digest('hex')
        params = { ...params, params: { ...args, searchId } }
      }
      if (method === 'server.req' && isRecord(params) && params.method === 'git.workspaceInfo') {
        const { targetId } = params
        const projects = await invoke('projects.list', { targetId })
        const targetProjects = Array.isArray(projects) ? projects.filter((item) => item?.targetId === targetId) : []
        params = { targetId, method: params.method, params: scopedThreadParams(params.method, params.params, targetProjects) }
      }
      if (method === 'server.req' && isRecord(params) && params.method === 'fs.read') {
        return sendJson(res, 200, await mobileProjectPreview(invoke, params))
      }
      if (method === 'mobile.image.preview') {
        return sendJson(res, 200, await mobileSandboxImage(invoke, params))
      }
      const result = isMobileFileMethod(method)
        ? await mobileProjectFiles(invoke, method, params, deviceId)
        : isMobileTerminalMethod(method)
          ? await this.options.terminals.run(invoke, deviceId, method, params)
          : method === 'server.req' && isRecord(params) && params.method === 'codex.attach'
            ? await this.attach(deviceId, eventClientId(req), params)
            : await invoke(method satisfies BackendMethod, params)
      if (method === 'targets.list' && Array.isArray(result)) {
        // 电脑账户已按手动改名、SSH 名、机器名解析。只返回当前目标的名称，账户状态不下发。
        const names = new Map<string, string>()
        if (this.options.accountEnroll) {
          const status = await invoke('account.status', {}).catch(() => null)
          if (isRecord(status) && Array.isArray(status.machines)) {
            for (const machine of status.machines) {
              if (isRecord(machine) && typeof machine.targetId === 'string' && typeof machine.name === 'string' && machine.name.trim()) {
                names.set(machine.targetId, machine.name.trim())
              }
            }
          }
        }
        return sendJson(res, 200, result.map((item: unknown) => {
          if (!isRecord(item)) return item
          const { note: _note, ...target } = item
          const name = typeof target.id === 'string' && names.get(target.id)
          return name ? { ...target, name } : target
        }))
      }
      // 电脑端隐藏的项目手机端同样不显示；按 id 访问文件、终端仍走未过滤的内部列表。
      if (method === 'projects.list' && Array.isArray(result)) {
        return sendJson(res, 200, result.filter((item) => !(isRecord(item) && item.hidden === true)))
      }
      if (method === 'server.req' && isRecord(params) && isRecord(result)) {
        // Clients need support from both the target and this gateway's Agent allowlist.
        if ((params.method === 'codex.open' && isRecord(result.capabilities) && result.capabilities.threadRecovery === true) ||
            (params.method === 'codex.status' && result.threadRecovery === true)) {
          result.mobileThreadRecovery = true
        }
        if (params.method === 'codex.status' && isRecord(result.notifications)) {
          return sendJson(res, 200, { ...result, guardedNotifications: true })
        }
        const supported = params.method === 'codex.open' && isRecord(result.capabilities)
          ? result.capabilities.accessModes
          : params.method === 'codex.attach' ? result.accessModes : undefined
        if (supported === true) return sendJson(res, 200, { ...result, mobileAccessModes: true })
      }
      return sendJson(res, 200, result ?? null)
    } catch (err) {
      const error = toWireError(err)
      recoveryError = error.code
      const status = error.code === 'invalid_params' ? 400 : error.code === 'not_found' ? 404 : error.code === 'access_mode_changed' ? 409
        : ['queue_session_changed', 'operation_unknown', 'operation_conflict', 'term_input_rejected'].includes(error.code) ? 409
        : error.code === 'operation_revoked' ? 401
        : ['access_settings_unavailable', 'operation_storage_unavailable'].includes(error.code) ? 503
        : error.code === 'forbidden' || error.code === 'permission' || error.code === 'terminal_disabled' ? 403 : 502
      return sendError(res, status, error.code, redactToken(error.message) || '电脑端请求失败')
    } finally {
      if (phase && started !== undefined) {
        this.options.router.logMobileRecovery?.(phase, performance.now() - started,
          res.destroyed && !res.writableFinished ? 'disconnected' : recoveryError)
      }
    }
  }

  private async dispatchOperation(deviceId: string, method: 'codex.send' | 'mobile.turn.start', params: JsonRecord): Promise<JsonRpcResponse> {
    const operations = this.options.operations
    if (!operations) throw new RouterError('unknown_method', '电脑暂不支持待发操作回执')
    const { targetId, projectId, msg } = params
    const agent = isAgentKind(params.agent) ? params.agent : 'codex'
    if (params.replyViaHttp !== true || !isJsonRpcRequest(msg) || !isRecord(msg.params) ||
        (msg.method !== 'thread/start' && msg.method !== 'turn/start') ||
        typeof targetId !== 'string' || !targetId || typeof projectId !== 'string' || !projectId) {
      throw new RouterError('invalid_params', '待发操作缺少项目或 Agent 参数')
    }
    const id = operationId(params.operationId)
    const creationId = msg.method === 'turn/start' ? operationId(params.creationOperationId) : null
    const args = msg.params
    if (creationId !== null && args.clientUserMessageId !== id) {
      throw new RouterError('invalid_params', '首条消息缺少与待发操作对应的消息 ID')
    }
    const fingerprint = mobileOperationKey({ method, projectId, targetId, agent, creationId, request: msg.method,
      args, accessMode: params.accessMode, inheritAccess: params.inheritAccess })
    if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
    const reply = await operations.run(deviceId, id, fingerprint, async () => {
      const [projects, settings] = await Promise.all([this.options.router.invoke('projects.list', { targetId }), this.readSettings()])
      if (!settings) throw new RouterError('access_settings_unavailable', '暂时无法核对电脑的 Agent 设置，请重试')
      const agentPrefs = mobileAgentsFromSettings(settings).agents[targetId]?.[agent]
      if (agentPrefs?.enabled === false) throw new RouterError('forbidden', '该 Agent 已在电脑设置中关闭')
      const project = Array.isArray(projects) && projects.find((candidate) => isRecord(candidate) &&
        candidate.id === projectId && candidate.targetId === targetId && candidate.hidden !== true)
      if (!isRecord(project) || typeof project.path !== 'string' || !project.path) {
        throw new RouterError('not_found', '电脑上找不到该项目，请刷新项目列表')
      }
      const cwd = projectPathKey(project.path)
      const scope = mobileOperationKey([targetId, projectId, cwd, agent, agentPrefs?.runtimeId])
      if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
      if (creationId !== null) {
        if (creationId === id || typeof args.threadId !== 'string') throw new RouterError('invalid_params', '首条消息缺少新建对话记录')
        await operations.getCreation(deviceId, creationId, scope, args.threadId)
        const accessParams = await this.turnParams(method, params)
        if (!isRecord(accessParams) || !isJsonRpcRequest(accessParams.msg)) {
          throw new RouterError('invalid_params', '待发消息 RPC 参数无效')
        }
        return { scope, params: { targetId, agent, msg: accessParams.msg } }
      }
      if (typeof args.cwd !== 'string' || projectPathKey(args.cwd) !== cwd) {
        throw new RouterError('operation_conflict', '待发对话与当前项目路径不一致')
      }
      return { scope, params: { targetId, agent, msg: { ...msg, params: { cwd: project.path } } } }
    }, async (forward) => {
      if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
      // 回执随操作写入，与手机这一条 HTTP 请求及事件流的生命周期无关。
      const result = await this.awaitAgentReply(forward, AbortSignal.timeout(25_000))
      return operationReply(msg.method, result)
    })
    if (!this.options.devices.isPaired(deviceId)) throw this.operationRevoked()
    return { ...reply, id: msg.id }
  }

  private operationRevoked(): RouterError {
    return new RouterError('operation_revoked', '设备未配对或令牌已失效')
  }

  private readQueueSession(params: unknown): string | undefined {
    if (!isRecord(params) || params.session === undefined) return undefined
    if (typeof params.session !== 'string' || !/^[0-9a-f-]{36}$/.test(params.session)) {
      throw new RouterError('invalid_params', '排队消息参数无效')
    }
    return params.session
  }

  /** 发送一轮前补上访问模式：手机直发与锁屏代发共用，保证两条路径的权限一致。 */
  private async turnParams(method: 'codex.send' | 'mobile.turn.start', params: unknown): Promise<unknown> {
    if (isRecord(params) && isRecord(params.msg) && isRecord(params.msg.params)) {
      const { method: request, params: args } = params.msg
      const mayStartWork = request === 'thread/goal/set' &&
        (args.status !== 'paused' || args.objective !== undefined || args.tokenBudget !== undefined)
      if (mayStartWork && typeof params.targetId === 'string' && typeof args.threadId === 'string' &&
          await this.requiresDefaultAccess(params.targetId, 'codex', args.threadId)) {
        throw new RouterError('forbidden', '项目未信任')
      }
    }
    if (!isRecord(params) || !isRecord(params.msg) || params.msg.method !== 'turn/start' || !isRecord(params.msg.params)) {
      return method === 'mobile.turn.start' ? mobileTurnParams(params) : params
    }
    if (method === 'mobile.turn.start' && params.accessMode === 'default' && params.inheritAccess === false) {
      return mobileTurnParams(params)
    }
    const agent = isAgentKind(params.agent) ? params.agent : 'codex'
    const { targetId } = params
    const { threadId } = params.msg.params
    const useDefault = agent !== 'pi' && typeof targetId === 'string' && typeof threadId === 'string' &&
      await this.requiresDefaultAccess(targetId, agent, threadId)
    if (method === 'mobile.turn.start') {
      if (useDefault) return mobileTurnParams(params, undefined, true)
      const settings = params.inheritAccess === true ? await this.readSettings() : undefined
      return mobileTurnParams(params, settings)
    }
    if (agent === 'pi' || useDefault) return params
    // 普通入口没有可验证的继承档位，只沿用旧手机能识别的共同档位。
    const mode = legacyGlobalAccessMode(mobileGlobalAccessModes(await this.readSettings()))
    return { ...params, msg: { ...params.msg, params: { ...params.msg.params, ...turnAccessOverride(agent, mode) } } }
  }

  private async requiresDefaultAccess(targetId: string, agent: 'codex' | 'claude', threadId: string): Promise<boolean> {
    const projects = await this.options.router.invoke('projects.list', { targetId })
    if (!Array.isArray(projects)) return true
    const untrusted = projects.flatMap((project) =>
      isRecord(project) && project.trusted === false && typeof project.path === 'string' ? [project.path] : [])
    if (untrusted.length === 0) return false

    // 只根据 Agent 报告的工作目录判断，查不到时使用默认权限。
    try {
      const response = await this.awaitAgentReply({
        targetId, agent, msg: { id: randomUUID(), method: 'thread/read', params: { threadId, includeTurns: false } },
      }, AbortSignal.timeout(5_000))
      if (!isRecord(response) || !isRecord(response.result) || !isRecord(response.result.thread)) return true
      const { id, cwd } = response.result.thread
      return id !== threadId || typeof cwd !== 'string' || !cwd || isPathUntrusted(untrusted, cwd)
    } catch {
      return true
    }
  }

  /** 代发队列里的一条：与手机直发走同一套参数处理，回包超时视为结果未确认。 */
  private async relaySend(request: RelayRequest, lifetime: AbortSignal): Promise<unknown> {
    const raw = forwardRpcParams({ method: request.method, params: request.params }, request.method)
    if (!isRecord(raw) || !isRecord(raw.msg)) throw new RouterError('invalid_params', '排队消息参数无效')
    // 每次发送生成新的请求 ID，与手机自身的 RPC 编号互不干扰。
    const params = await this.turnParams(request.method, { ...raw, msg: { ...raw.msg, id: randomUUID() } })
    if (!isRecord(params)) throw new RouterError('invalid_params', '排队消息参数无效')
    try {
      return await this.awaitAgentReply(params, AbortSignal.any([lifetime, AbortSignal.timeout(25_000)]))
    } catch (err) {
      // 已转发但没等到回包时，目标机可能已经开始这一轮，交给用户核对。
      if (isRecord(err) && (err.code === 'timeout' || err.code === 'network')) {
        throw { unconfirmed: true, message: '发送结果未确认' }
      }
      throw err
    }
  }

  private async invokeAgentRequest(res: ServerResponse, params: JsonRecord, method: string): Promise<unknown> {
    const lifetime = new AbortController()
    const close = () => lifetime.abort()
    res.once('close', close)
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)])
      const timeoutMessage = method === 'thread/start' ? '新建对话结果未确认，请检查电脑连接后重试'
        : method === 'turn/start' || method === 'turn/steer' ? undefined : '操作结果未确认，请检查对话后重试'
      return remoteAgentReply(method, await this.awaitAgentReply(params, signal, timeoutMessage))
    } finally {
      res.off('close', close)
      lifetime.abort()
    }
  }

  private awaitAgentReply(params: JsonRecord, signal: AbortSignal, timeoutMessage = '发送结果未确认'): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      signal.throwIfAborted()
      let settled = false
      let release: (() => void) | undefined
      const abort = () => finish(() => reject(new RouterError('timeout', timeoutMessage)))
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', abort)
        release?.()
        action()
      }
      signal.addEventListener('abort', abort, { once: true })
      const msg = isRecord(params.msg) ? params.msg : undefined
      const args = isRecord(msg?.params) ? msg.params : undefined
      const agent = params.agent ?? 'codex'
      const steer = msg?.method === 'turn/steer'
      if (msg && (msg.method === 'turn/start' || steer) && isAgentKind(agent) && typeof args?.clientUserMessageId === 'string' &&
        typeof args.threadId === 'string') {
        const observe = turnReceiptObserver({ agent, clientId: args.clientUserMessageId, threadId: args.threadId, steer })
        const receive = (target: string, source: unknown, event: unknown) => {
          if (target !== params.targetId || source !== agent) return
          const turn = observe(event)
          if (turn) finish(() => resolve({ id: msg.id, result: steer ? { turnId: turn.id } : { turn } }))
        }
        this.receipts.add(receive)
        release = () => this.receipts.delete(receive)
      }
      void this.options.router.invoke('codex.send', params, {
        signal,
        receive: ({ msg }) => finish(() => resolve(msg)),
      }).catch((error) => finish(() => reject(error)))
    })
  }

  private invokeCodex(deviceId: string, params: unknown): Promise<unknown> {
    const method = isRecord(params) && isJsonRpcRequest(params.msg) ? params.msg.method : undefined
    return this.options.router.invoke('codex.send', params, {
      signal: this.options.events.replySignal(deviceId),
      receive: (payload) => this.options.events.broadcast({
        name: 'codex.recv', payload: { ...payload, msg: remoteAgentReply(method, payload.msg) },
      }, deviceId),
    })
  }

  private approvalParams(params: JsonRecord, msg: { id: JsonRpcId; result?: unknown; qingcodeNotification?: unknown }): JsonRecord {
    const fields = this.approvals.get(replayStreamKey(params.targetId, params.agent))?.get(msg.id)
    if (!fields) throw new RouterError('forbidden', '该 Agent 请求不允许由手机响应')
    if (!isRecord(msg.result) || !Object.keys(msg.result).length ||
        Object.keys(msg.result).some((key) => !fields.includes(key))) {
      throw new RouterError('invalid_params', 'Agent 审批响应格式无效')
    }
    const guard = msg.qingcodeNotification
    if (guard !== undefined && (!isRecord(guard) || typeof guard.instance !== 'string' || !Number.isSafeInteger(guard.seq))) {
      throw new RouterError('invalid_params', 'Agent 审批响应格式无效')
    }
    return { targetId: params.targetId, agent: params.agent, msg: { id: msg.id, result: msg.result,
      ...(isRecord(guard) ? { qingcodeNotification: { instance: guard.instance, seq: guard.seq } } : {}) } }
  }

  /** 设置不可用（旧版本未注册 settings.get 或读取失败）时返回 null，调用方按默认处理。 */
  private async readSettings(): Promise<unknown> {
    try {
      return await this.options.router.invoke('settings.get', {})
    } catch {
      return null
    }
  }
}
