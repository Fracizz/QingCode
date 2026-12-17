// 终端预热：按「连接」开关，向目标 daemon 声明当前项目希望保持的预热终端（一个 Shell，加上默认方式为终端的 Agent 各一个）。
// daemon 负责准备、补位与过期；这里只在项目、设置或连接变化时重新声明，并每 5 分钟续期。
import { useEffect } from 'react'
import type { TermAgentLaunch, WorkspaceMethods } from '@qn/protocol'
import type { AppSettings } from '../../../../shared/backendApi'
import { terminalPrewarmEnabled } from '../../../../shared/terminalPrewarm'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'
import { prefersTerminal, terminalAgentLaunch, terminalAgents } from './agentConversation'
import { useTerminalModelKey } from './terminalModelPrefs'

const RENEW_MS = 5 * 60 * 1000

export type PrewarmDeclaration = { cwd: string; shell: boolean; agents: TermAgentLaunch[] }

/** 当前项目的预热声明；关闭时返回空集合，用于让 daemon 结束已准备的终端。 */
export function prewarmDeclaration(
  settings: AppSettings,
  targetId: string,
  cwd: string,
  availability?: Parameters<typeof terminalAgents>[2],
): PrewarmDeclaration {
  if (!terminalPrewarmEnabled(settings.terminalPrewarm, targetId)) return { cwd, shell: false, agents: [] }
  // 未安装的 Agent 预热只会反复启动失败，跳过。
  const agents = terminalAgents(settings, targetId, availability)
    .filter((agent) => prefersTerminal(settings, targetId, agent))
    .map((agent) => terminalAgentLaunch(settings, targetId, { kind: agent }))
  return { cwd, shell: true, agents }
}

/** 尚未选中项目时就让 Windows 目标准备 Claude。当前项目仍发完整声明，兼容旧 daemon。 */
export function connectionPrewarmPlan(
  settings: AppSettings,
  states: Record<string, { state: string }>,
  availability: Record<string, Parameters<typeof terminalAgents>[2]>,
  projectTarget: string | null,
): [string, TermAgentLaunch][] {
  const plan: [string, TermAgentLaunch][] = []
  for (const [id, state] of Object.entries(states)) {
    if (state.state !== 'ready' || id === projectTarget || !terminalPrewarmEnabled(settings.terminalPrewarm, id)) continue
    if (prefersTerminal(settings, id, 'claude') && terminalAgents(settings, id, availability[id]).includes('claude')) {
      plan.push([id, terminalAgentLaunch(settings, id, { kind: 'claude' })])
    }
  }
  return plan
}

function declare(targetId: string, declaration: WorkspaceMethods['term.prewarm']['params']): void {
  // 旧版 Server 不支持预热时静默忽略，不影响正常打开终端。
  void serverCall(targetId, 'term.prewarm', declaration).catch(() => {})
}

export function useTerminalPrewarm(): void {
  const targetId = useCodex((state) => state.currentTargetId)
  const cwd = useCodex((state) => state.currentCwd)
  const states = useTargets((state) => state.states)
  const ready = targetId && states[targetId]?.state === 'ready'
  const settings = useSettings((state) => state.settings)
  const availability = useCodex((state) => state.agents)
  // 等已保存的关闭、SDK 和 Agent 偏好加载完，避免启动时抢先预热。
  const loaded = useSettings((state) => state.loaded)
  const enabled = loaded && !!targetId && terminalPrewarmEnabled(settings.terminalPrewarm, targetId)
  // Claude 预热按新会话的模型偏好启动，偏好变化后重新声明，领取时规格才能对上。
  useTerminalModelKey(targetId)
  const key = enabled && cwd && ready ? JSON.stringify(prewarmDeclaration(settings, targetId, cwd, availability[targetId])) : null
  const connections = JSON.stringify(loaded ? connectionPrewarmPlan(settings, states, availability, cwd ? targetId : null) : [])

  useEffect(() => {
    const plan = JSON.parse(connections) as ReturnType<typeof connectionPrewarmPlan>
    if (!plan.length) return
    const renew = () => {
      for (const [id, agent] of plan) declare(id, { scope: 'connection', shell: false, agents: [agent] })
    }
    renew()
    const timer = setInterval(renew, RENEW_MS)
    return () => {
      clearInterval(timer)
      for (const [id] of plan) declare(id, { scope: 'connection', shell: false, agents: [] })
    }
  }, [connections])

  useEffect(() => {
    if (!targetId || !cwd || !key || !enabled) return
    const declaration = JSON.parse(key) as PrewarmDeclaration
    declare(targetId, declaration)
    const timer = setInterval(() => declare(targetId, declaration), RENEW_MS)
    return () => {
      clearInterval(timer)
      // 切换项目、关闭预热或改动 Agent 时撤销旧声明；新声明随后由下一次 effect 发出。
      declare(targetId, { cwd, shell: false, agents: [] })
    }
  }, [targetId, cwd, key, enabled])
}
