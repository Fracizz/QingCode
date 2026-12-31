import { randomUUID } from 'node:crypto'
import { classifyJsonRpc, type AgentKind, type AgentReplayCursor, type BackgroundTaskSnapshot } from '@qn/protocol'
import { AgentHostError, AgentStream, type AgentHost, type AgentHostHub, type AgentOpenOptions } from './agentHost'
import { asRecord } from './agentV2'
import type { CodexHost } from './codexHost'
import type { ClaudeBridge } from './claude/bridge'

export type HostFactory = (hub: AgentHostHub) => AgentHost
type Slot = { host: AgentHost; threads: Set<string>; prefix: string }
type Send = Parameters<AgentHost['handleClientMessage']>
const RESUME_CLIENT = -2147483647

function busy(host: AgentHost) {
  return !!(host.activeTurns || host.hasPendingTurns || host.hasScheduledWork || host.backgroundTasks ||
    host.hasPrivateSessions || host.hasUnsavedSessions || host.hasOutstandingRequests || host.busyInWorkspace?.(() => true))
}

// One router per agent, independent of the number of desktop/mobile connections.
// A candidate is prepared off the request path. Only a successful open publishes it.
export class SessionRouter implements AgentHost {
  private current: Slot
  private previous?: Slot
  private readonly stream = new AgentStream()
  private readonly releasing = new Map<string, Promise<void>>()
  private readonly restore = new Set<string>()
  private readonly resuming = new Map<string, { request: string; queue: Send[]; timer: NodeJS.Timeout }>()
  private options?: AgentOpenOptions
  private opens = 0
  private stopped = false
  private closing?: Promise<void>
  private preparing = false
  private revision = 0

  constructor(readonly agent: AgentKind, private readonly hub: AgentHostHub, create: HostFactory,
    private readonly interrupted: (threads: ReadonlySet<string>) => void) {
    this.current = this.makeSlot(create, '')
  }

  private makeSlot(create: HostFactory, prefix: string): Slot {
    const threads = new Set<string>()
    const slot = { threads, prefix } as Slot
    slot.host = create({
      ...this.hub, stream: this.stream, namespace: prefix,
      claim: (id) => { threads.add(id) },
      loaded: (id) => {
        if (slot === this.current) this.restore.delete(id)
      },
      listStatus: (data) => {
        if (slot !== this.current || !this.previous) return data
        // Keep the primary provider's pagination, archive and cwd filters.
        const active = new Set(this.previous.host.notificationSnapshot?.().running)
        return data.map(value => {
          const thread = asRecord(value)
          if (typeof thread?.id !== 'string' || !active.has(thread.id)) return value
          return { ...thread, status: { type: 'active', activeFlags: [] } }
        })
      },
      send: (client, frame) => {
        if (client === RESUME_CLIENT && frame.t === 'codex.recv') {
          const response = asRecord(frame.msg)
          for (const [id, flight] of this.resuming) {
            if (flight.request !== response?.id) continue
            const thread = asRecord(asRecord(response.result)?.thread)
            this.resumed(id, response.error ?? (thread?.id === id ? undefined : { code: -32000, message: 'Session resume failed' }))
            break
          }
          return
        }
        this.hub.send(client, frame)
      },
      broadcastEvt: (name, payload) => {
        if (slot !== this.current && slot !== this.previous) return
        if (name === 'codex.exited' && this.previous && !this.stopped) {
          // A provider crash must never mark the sibling's running turns lost.
          this.interrupted(threads)
          return
        }
        this.hub.broadcastEvt(name, payload)
      },
    })
    return slot
  }

  async stage(create: HostFactory): Promise<boolean> {
    // Reconnect and background deployment can finish in either order.
    // Wait for the negotiated configuration without blocking client requests.
    for (let i = 0; i < 50 && this.opens && !this.stopped; i++) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (this.stopped || this.previous || this.preparing || this.opens || this.closing) return false
    const revision = this.revision
    this.preparing = true
    let next: Slot | undefined
    try {
      next = this.makeSlot(create, randomUUID() + '/')
      if (this.current.host.status().running) {
        if (!this.options) return false
        await next.host.open(this.options)
        if (!next.host.status().running) return false
      }
      if (this.stopped || this.revision !== revision || this.opens) return false
      this.previous = this.current
      this.current = next
      return true
    } finally {
      if (next && this.current !== next) next.host.shutdown()
      this.preparing = false
    }
  }

  // A sleeping loop owns its CLI. Other conversations can still move once
  // the provider confirms that it has released them. Serialize sends with
  // that confirmation and keep ownership on refusal or timeout.
  drain(): void {
    const old = this.previous
    if (!old || this.stopped || this.opens || this.releasing.size || !this.primary.status().running && old.host.status().running) return
    if (busy(old.host)) {
      if (!old.host.releaseThread) return
      for (const id of [...old.threads].slice(0, 8)) {
        old.threads.delete(id)
        old.threads.add(id)
        const release = Promise.resolve().then(() => old.host.releaseThread!(id)).then(released => {
          if (!released || this.stopped) return
          old.threads.delete(id)
          this.restore.add(id)
        }).catch(() => {}).finally(() => { this.releasing.delete(id) })
        this.releasing.set(id, release)
      }
      return
    }
    this.previous = undefined
    for (const id of old.threads) this.restore.add(id)
    if (old.host.shutdownForUpgrade) {
      this.closing = old.host.shutdownForUpgrade().catch(() => {
        this.hub.log('Could not confirm retired provider exit', 'warn')
      }).finally(() => { this.closing = undefined })
    } else old.host.shutdown()
  }

  get primary() { return this.current.host }
  get previousTurns() { return this.previous?.host.activeTurns ?? 0 }
  get draining() { return !!(this.previous || this.closing) }
  get all() { return this.previous ? [this.primary, this.previous.host] : [this.primary] }
  forThread(id: string) { return this.previous?.threads.has(id) ? this.previous.host : this.primary }
  get codexHost() { return this.agent === 'codex' ? this.primary as CodexHost : undefined }
  get claudeHost() { return this.agent === 'claude' && 'nativeSessionId' in this.primary ? this.primary as ClaudeBridge : undefined }
  get lastSeq() { return this.primary.lastSeq }
  get activeTurns() { return this.all.reduce((n, h) => n + h.activeTurns, 0) }
  get hasPendingTurns() {
    return !!(this.opens || this.preparing || this.closing || this.releasing.size || this.resuming.size ||
      this.all.some(h => h.hasPendingTurns || h.hasOutstandingRequests))
  }
  get hasPrivateSessions() { return this.all.some(h => h.hasPrivateSessions) }
  get hasScheduledWork() { return this.all.some(h => h.hasScheduledWork) }
  get backgroundTasks() { return this.all.reduce((n, h) => n + (h.backgroundTasks ?? 0), 0) }
  busyInWorkspace(matches: (cwd?: string) => boolean) {
    return this.all.some(h => h.busyInWorkspace?.(matches) ?? !!(h.activeTurns || h.hasPendingTurns))
  }
  backgroundTaskSnapshot(): BackgroundTaskSnapshot {
    return { method: 'qingcode/backgroundTasks/snapshot', params: {
      threads: this.all.flatMap(h => h.backgroundTaskSnapshot?.().params.threads ?? []),
    } }
  }
  notificationSnapshot() {
    const current = this.primary.notificationSnapshot!()
    const previous = this.previous?.host.notificationSnapshot?.()
    if (!previous) return current
    return { ...current, running: [...previous.running, ...current.running], completed: [...previous.completed, ...current.completed] }
  }
  pendingInteractionIds() { return this.primary.pendingInteractionIds() }
  attach(client: number, sinceSeq: number) { return this.primary.attach(client, sinceSeq) }
  replayPage(cursor: AgentReplayCursor, budget?: number) { return this.primary.replayPage(cursor, budget) }
  status() {
    const status = this.primary.status()
    return { ...status, running: status.running || !!this.previous?.host.status().running, activeTurns: this.activeTurns }
  }
  processRoots() {
    const roots = this.all.map(h => h.processRoots?.()).filter(r => r !== undefined)
    return { pids: roots.flatMap(r => r.pids), unattributed: roots.reduce((n, r) => n + r.unattributed, 0) }
  }

  async open(options: AgentOpenOptions = {}) {
    this.opens++
    this.revision++
    try {
      const result = await this.primary.open(options)
      if (!options.keepSdkMode || !this.options) this.options = options
      return result
    } catch (error) {
      // Constructors belong to different bundles, so instanceof alone is insufficient.
      if (error instanceof Error && error.name === 'AgentHostError' && 'code' in error && typeof error.code === 'string') {
        throw new AgentHostError(error.code, error.message)
      }
      throw error
    } finally {
      this.opens--
    }
  }

  handleClientMessage(...args: Send): void {
    const msg = asRecord(args[1])
    if (!msg || this.stopped) return
    if (this.previous && classifyJsonRpc(msg) === 'response') {
      const slot = typeof msg.id === 'string' && msg.id.startsWith(this.current.prefix) ? this.current : this.previous
      return slot.host.handleClientMessage(...args)
    }
    const id = asRecord(msg.params)?.threadId
    if (typeof id !== 'string') return this.primary.handleClientMessage(...args)
    const releasing = this.releasing.get(id)
    if (releasing) {
      void releasing.then(() => this.handleClientMessage(...args))
      return
    }
    if (this.previous?.threads.has(id)) return this.previous.host.handleClientMessage(...args)
    const flight = this.resuming.get(id)
    if (flight) {
      flight.queue.push(args)
      return
    }
    if (this.restore.has(id)) {
      if (this.closing) {
        void this.closing.then(() => this.handleClientMessage(...args))
        return
      }
      if (msg.method === 'turn/start' && classifyJsonRpc(msg) === 'request') {
        // The client may still have the conversation open. Never replay a user
        // message to discover whether the new provider has loaded its thread.
        const timer = setTimeout(() => this.resumed(id, { code: -32000, message: 'Session resume timed out' }), 30_000)
        timer.unref()
        const request = randomUUID()
        this.resuming.set(id, { request, queue: [args], timer })
        this.primary.handleClientMessage(RESUME_CLIENT, { id: request, method: 'thread/resume', params: { threadId: id, excludeTurns: true } }, args[2])
        return
      }
    }
    this.primary.handleClientMessage(...args)
  }

  private resumed(id: string, error: unknown) {
    const flight = this.resuming.get(id)
    if (!flight) return
    clearTimeout(flight.timer)
    this.resuming.delete(id)
    if (!error) this.restore.delete(id)
    for (const args of flight.queue) {
      if (!error) this.primary.handleClientMessage(...args)
      else if (classifyJsonRpc(args[1]) === 'request') {
        this.hub.send(args[0], { t: 'codex.recv', seq: null, msg: { id: asRecord(args[1])?.id, error } })
      }
    }
  }

  detach(client: number) {
    for (const host of this.all) host.detach(client)
  }
  private stop() {
    this.stopped = true
    for (const flight of this.resuming.values()) clearTimeout(flight.timer)
    this.resuming.clear()
  }
  async retire(accountChanged?: boolean) {
    this.stop()
    return (await Promise.all(this.all.map(h => h.retire(accountChanged)))).flat()
  }
  shutdown() {
    this.stop()
    for (const host of this.all) host.shutdown()
  }
  async shutdownForUpgrade() {
    this.stop()
    await Promise.all([this.closing, ...this.all.map(h => h.shutdownForUpgrade ? h.shutdownForUpgrade() : h.shutdown())])
  }
}
