import { AGENT_CAPABILITIES, QUOTA_ACTIVITY_EVENT, type AgentKind, type QuotaActivityEvent, type ServerMessage } from '@qn/protocol'
import type { AgentHost } from './agentHost'

type HostActivity = Pick<AgentHost, 'activeTurns' | 'backgroundTasks'>

export class QuotaActivity {
  private readonly lastActivity = new Map<AgentKind, number>()
  private readonly backgroundTasks = new Map<AgentKind, number>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  observe(agent: AgentKind, method: unknown, host: HostActivity): ServerMessage | undefined {
    if (!AGENT_CAPABILITIES[agent].rateLimits && !AGENT_CAPABILITIES[agent].openCodeGoQuota) return
    if (method === 'qingcode/backgroundTasks/updated') {
      const count = host.backgroundTasks ?? 0
      const previous = this.backgroundTasks.get(agent) ?? 0
      if (count === previous) return
      this.backgroundTasks.set(agent, count)
      if (count === 0) this.lastActivity.set(agent, this.now())
    } else if (method === 'turn/completed' || method === 'turn/aborted') {
      this.lastActivity.set(agent, this.now())
    } else if (method !== 'turn/started') return
    return this.snapshot(agent, host, false)
  }

  snapshot(agent: AgentKind, host: HostActivity, attached: boolean): ServerMessage | undefined {
    if (!AGENT_CAPABILITIES[agent].rateLimits && !AGENT_CAPABILITIES[agent].openCodeGoQuota) return
    const last = this.lastActivity.get(agent)
    return {
      t: 'evt', name: QUOTA_ACTIVITY_EVENT, payload: {
        agent,
        active: host.activeTurns > 0 || (host.backgroundTasks ?? 0) > 0,
        idleForMs: last === undefined ? null : this.now() - last,
        attached,
      } satisfies QuotaActivityEvent,
    }
  }

  clear(agent: AgentKind): void {
    this.lastActivity.delete(agent)
    this.backgroundTasks.delete(agent)
  }
}
