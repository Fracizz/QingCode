import { isJsonRpcRequest, isJsonRpcResponse, type AgentKind, type JsonRpcId, type MobileLinkDrop, type TargetStateEvent } from '@qn/protocol'
import { logId, turnLogFields, type Logger } from '../../../../packages/server/src/log'
import type { BackendEvents } from '../shared/backendApi'

type Outcome = 'acknowledged' | 'agent_error' | 'send_failed' | 'timeout' | 'disconnected'
type Complete = (outcome: Outcome, code?: number) => void
export type MobileRecoveryPhase = 'codex.open' | 'codex.attach' | 'mobile.history.open' | 'mobile.history.read'
const mobileRecoveryCodes = new Set([
  'timeout', 'not_connected', 'disconnected', 'response_too_large', 'invalid_response', 'invalid_params', 'forbidden', 'internal',
])
const turnKey = (targetId: string, agent: AgentKind, id: JsonRpcId) => JSON.stringify([targetId, agent, id])

export class BackendDiagnostics {
  private readonly connections = new Map<string, { state: TargetStateEvent['state']; start?: number }>()
  private readonly desktopTurns = new Map<string, Complete>()

  constructor(private readonly logger: Pick<Logger, 'info' | 'warn'>) {}

  connection({ id, state }: TargetStateEvent): void {
    const previous = this.connections.get(id)
    if (state === previous?.state) return
    const now = performance.now()
    const start = previous?.start ?? (state === 'connecting' || state === 'deploying' ? now : undefined)
    if (state === 'idle') this.connections.delete(id)
    else this.connections.set(id, { state, ...((state === 'connecting' || state === 'deploying') ? { start: start ?? now } : {}) })
    const elapsed = start === undefined ? '' : ` elapsedMs=${Math.round(now - start)}`
    const event = `target.connection target=${logId(id)} state=${state}${elapsed}`
    if (state === 'error') this.logger.warn(event)
    else this.logger.info(event)
  }

  retry(id: string, attempt: number, delayMs: number, reason?: string): void {
    const cause = reason ? ` reason=${reason}` : ''
    this.logger.info(`target.reconnect target=${logId(id)} attempt=${attempt} delayMs=${delayMs}${cause}`)
  }

  mobileRecovery(phase: MobileRecoveryPhase, elapsedMs: number, errorCode?: string): void {
    // 只记录网关阶段和已知错误码，目标响应、地址和对话内容不进入诊断日志。
    const result = errorCode === undefined ? 'ok' : mobileRecoveryCodes.has(errorCode) ? errorCode : 'other'
    const entry = `mobile.recovery phase=${phase} outcome=${result} elapsedMs=${Math.round(elapsedMs)}`
    if (errorCode === undefined) this.logger.info(entry)
    else this.logger.warn(entry)
  }

  mobileLinkDrop({ at, route, elapsedMs, reason }: MobileLinkDrop): void {
    this.logger.info(`mobile.linkDrop at=${new Date(at).toISOString()} route=${route} elapsedMs=${elapsedMs} reason=${reason}`)
  }

  startTurn(source: 'desktop' | 'mobile', targetId: string, agent: AgentKind, msg: unknown, timeoutMs: number): Complete | undefined {
    if (!isJsonRpcRequest(msg)) return
    const turn = turnLogFields(msg)
    if (!turn) return
    const start = performance.now()
    const fields = `source=${source} target=${logId(targetId)} agent=${agent} ${turn}`
    this.logger.info(`turn.delivery ${fields} outcome=dispatching`)
    const key = turnKey(targetId, agent, msg.id)
    let done = false
    const complete: Complete = (outcome, code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (this.desktopTurns.get(key) === complete) this.desktopTurns.delete(key)
      const error = code === undefined ? '' : ` code=${code}`
      const entry = `turn.delivery ${fields} outcome=${outcome} elapsedMs=${Math.round(performance.now() - start)}${error}`
      if (outcome === 'acknowledged') this.logger.info(entry)
      else this.logger.warn(entry)
    }
    const timer = setTimeout(() => complete('timeout'), timeoutMs)
    timer.unref()
    if (source === 'desktop') {
      this.desktopTurns.get(key)?.('disconnected')
      this.desktopTurns.set(key, complete)
    }
    return complete
  }

  receive({ targetId, agent, seq, msg }: BackendEvents['codex.recv']): void {
    if (seq !== null || !isJsonRpcResponse(msg)) return
    const complete = this.desktopTurns.get(turnKey(targetId, agent ?? 'codex', msg.id))
    if ('error' in msg) complete?.('agent_error', msg.error.code)
    else complete?.('acknowledged')
  }

  detachDesktop(): void {
    for (const complete of this.desktopTurns.values()) complete('disconnected')
  }
}
