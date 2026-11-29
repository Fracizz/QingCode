import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPathUntrusted, resolveAccessMode, turnAccessOverride } from '@qn/codex-client'
import { isAgentKind, isJsonRpcRequest, isMobileFileMethod, isMobileTerminalMethod } from '@qn/protocol'
import type { BackendMethod } from '../../shared/backendApi'
import { redactToken } from '../remoteCommands'
import { RouterError, toWireError, type CodexReplyRoute } from '../router'
import type { MobileEventStreams } from './gatewayEvents'
import { HttpGatewayError, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { checkRpcWhitelist, forwardRpcParams, injectAgentPath, isRecord, mobileAgentsFromSettings, mobileGlobalAccess, mobileTurnParams, type JsonRecord } from './gatewayPolicy'
import { openMobileHistory } from './history'
import type { DeviceStore } from './pairing'
import { mobileProjectFiles } from './projectAccess'
import { MobileQueueRelay, parseRelayPut, type RelayRequest } from './queue'
import type { MobileTerminals } from './terminals'

export type RouterGateway = {
  invoke(method: string, params: unknown, route?: CodexReplyRoute): Promise<unknown>
  onEmit(listener: (name: string, payload: unknown) => void): () => void
}

interface MobileRpcOptions {
  router: RouterGateway
  devices: Pick<DeviceStore, 'isPaired'>
  events: MobileEventStreams
  terminals: MobileTerminals
  maxBodyBytes: number
}

export class MobileRpc {
  private readonly queue = new MobileQueueRelay({
    send: (request, signal) => this.relaySend(request, signal),
    notify: (deviceId, update) => this.options.events.broadcast({ name: 'mobile.queue', payload: update }, deviceId),
  })

  constructor(private readonly options: MobileRpcOptions) {}

  observeRouterEvent(name: string, payload: unknown): void {
    // 代发队列靠轮次事件判断何时续发；点对点回复（seq 为 null）不是轮次通知。
    if (name === 'codex.recv' && isRecord(payload) && typeof payload.seq === 'number' && typeof payload.targetId === 'string') {
      this.queue.onNotification(payload.targetId, payload.agent, payload.msg, payload.seq)
    }
    if (name === 'target.state' && isRecord(payload) && typeof payload.id === 'string' && payload.state !== 'ready') {
      this.queue.clearObservedTurns(payload.id)
    }
    if (name === 'server.evt') {
      if (isRecord(payload) && typeof payload.targetId === 'string') {
        if (payload.name === 'server.restarted') this.queue.clearObservedTurns(payload.targetId)
        if (payload.name === 'codex.exited') {
          const agent = isRecord(payload.payload) ? payload.payload.agent : undefined
          this.queue.clearObservedTurns(payload.targetId, isAgentKind(agent) ? agent : 'codex')
        }
      }
    }
  }

  revokeDevice(deviceId: string): void {
    this.queue.revokeDevice(deviceId)
  }

  clear(): void {
    this.queue.clear()
  }

  async handle(req: IncomingMessage, res: ServerResponse, deviceId: string): Promise<void> {
    const body = await readJsonBody(req, this.options.maxBodyBytes)
    if (!isRecord(body)) throw new HttpGatewayError(400, 'invalid_params', 'RPC 请求格式不正确')
    const allowed = checkRpcWhitelist(body.method, body.params)
    if (!allowed.ok) {
      const status = allowed.code === 'forbidden' ? 403 : 400
      return sendError(res, status, allowed.code, allowed.message)
    }
    const { method } = allowed
    let params = forwardRpcParams(body, method)
    if (method === 'server.req' && isRecord(params) && params.method === 'codex.open') {
      params = injectAgentPath(params, await this.readSettings())
    }
    try {
      const invoke = (name: string, value: unknown) => this.options.router.invoke(name, value)
      if (method === 'mobile.agents') {
        const settings = await this.readSettings()
        mobileGlobalAccess(settings)
        return sendJson(res, 200, { ...mobileAgentsFromSettings(settings), fastHistoryOpen: true, backgroundQueue: true })
      }
      if (method === 'mobile.queue.put') {
        const put = parseRelayPut(params)
        if (!put) throw new RouterError('invalid_params', '排队消息参数无效')
        // 请求体读取期间设备也可能被撤销。入队前重新核对配对状态。
        if (!this.options.devices.isPaired(deviceId)) {
          return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
        }
        this.queue.put(deviceId, put.address, put.item, put.running, put.activeTurnId)
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'mobile.queue.take') {
        return sendJson(res, 200, { queues: await this.queue.take(deviceId) })
      }
      if (method === 'mobile.history.open') {
        if (!isRecord(params) || typeof params.targetId !== 'string' || !params.targetId ||
            typeof params.threadId !== 'string' || !params.threadId || !isAgentKind(params.agent)) {
          throw new RouterError('invalid_params', '缺少目标、Agent 或对话 ID')
        }
        const lifetime = new AbortController()
        const close = () => lifetime.abort()
        if (res.destroyed) return
        res.once('close', close)
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)])
          const history = await openMobileHistory({ targetId: params.targetId, agent: params.agent, threadId: params.threadId },
            (value, route) => this.options.router.invoke('codex.send', value, route), signal)
          return sendJson(res, 200, history)
        } finally {
          res.off('close', close)
        }
      }
      if (method === 'codex.send' || method === 'mobile.turn.start') {
        params = await this.turnParams(method, params)
        if (res.destroyed) return
        if (!this.options.devices.isPaired(deviceId)) {
          return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
        }
        if (isRecord(body.params) && body.params.replyViaHttp === true && isRecord(params) &&
            isJsonRpcRequest(params.msg) && params.msg.method === 'turn/start') {
          return sendJson(res, 200, { reply: await this.invokeTurn(res, params) })
        }
        const result = await this.invokeCodex(deviceId, params)
        return sendJson(res, 200, result ?? null)
      }
      if (method === 'projects.save' && isRecord(params)) {
        // 手机可以添加或访问项目，信任状态只能通过电脑管理。
        const { targetId, path, name } = params
        params = { targetId, path, name }
      }
      const result = isMobileFileMethod(method)
        ? await mobileProjectFiles(invoke, method, params)
        : isMobileTerminalMethod(method)
          ? await this.options.terminals.run(invoke, deviceId, method, params)
          : await invoke(method satisfies BackendMethod, params)
      // 电脑端隐藏的项目手机端同样不显示；按 id 访问文件、终端仍走未过滤的内部列表。
      if (method === 'projects.list' && Array.isArray(result)) {
        return sendJson(res, 200, result.filter((item) => !(isRecord(item) && item.hidden === true)))
      }
      if (method === 'server.req' && isRecord(params) && isRecord(result)) {
        const supported = params.method === 'codex.open' && isRecord(result.capabilities)
          ? result.capabilities.accessModes
          : params.method === 'codex.attach' ? result.accessModes : undefined
        if (supported === true) return sendJson(res, 200, { ...result, mobileAccessModes: true })
      }
      return sendJson(res, 200, result ?? null)
    } catch (err) {
      const error = toWireError(err)
      const status = error.code === 'invalid_params' ? 400 : error.code === 'not_found' ? 404 : error.code === 'access_mode_changed' ? 409
        : error.code === 'access_settings_unavailable' ? 503
        : error.code === 'forbidden' || error.code === 'terminal_disabled' ? 403 : 502
      return sendError(res, status, error.code, redactToken(error.message) || '电脑端请求失败')
    }
  }

  /** 发送一轮前补上访问模式：手机直发与锁屏代发共用，保证两条路径的权限一致。 */
  private async turnParams(method: 'codex.send' | 'mobile.turn.start', params: unknown): Promise<unknown> {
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
    // 旧手机和读取总控失败的手机走普通入口，由网关补上当前总控。
    const mode = resolveAccessMode(agent, mobileGlobalAccess(await this.readSettings()))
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

  private async invokeTurn(res: ServerResponse, params: JsonRecord): Promise<unknown> {
    const lifetime = new AbortController()
    const close = () => lifetime.abort()
    res.once('close', close)
    try {
      return await this.awaitAgentReply(params, AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)]))
    } finally {
      res.off('close', close)
      lifetime.abort()
    }
  }

  private awaitAgentReply(params: JsonRecord, signal: AbortSignal): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      signal.throwIfAborted()
      const abort = () => reject(new RouterError('timeout', '发送结果未确认'))
      signal.addEventListener('abort', abort, { once: true })
      // 回包跟随发送请求，即使手机的事件流重连，也可以确认目标是否收到了这一轮。
      const finish = (action: () => void) => {
        signal.removeEventListener('abort', abort)
        action()
      }
      void this.options.router.invoke('codex.send', params, {
        signal,
        receive: ({ msg }) => finish(() => resolve(msg)),
      }).catch((error) => finish(() => reject(error)))
    })
  }

  private invokeCodex(deviceId: string, params: unknown): Promise<unknown> {
    return this.options.router.invoke('codex.send', params, {
      signal: this.options.events.replySignal(deviceId),
      receive: (payload) => this.options.events.broadcast({ name: 'codex.recv', payload }, deviceId),
    })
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
