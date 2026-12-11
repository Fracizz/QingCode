// 终端预热：按「连接」开关，向目标 daemon 声明当前项目希望保持的预热终端（一个 Shell，加上默认方式为终端的 Agent 各一个）。
// daemon 负责准备、补位与过期；这里只在项目、设置或连接变化时重新声明，并每 5 分钟续期。
import { useEffect } from 'react'
import type { TermAgentLaunch } from '@qn/protocol'
import type { AppSettings } from '../../../../shared/backendApi'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useDelegation } from '../delegation/delegationStore'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'
import { prefersTerminal, terminalAgentLaunch, terminalAgents } from './agentConversation'

const RENEW_MS = 5 * 60 * 1000

export type PrewarmDeclaration = { cwd: string; shell: boolean; agents: TermAgentLaunch[] }

/** 当前项目的预热声明；关闭时返回空集合，用于让 daemon 结束已准备的终端。 */
export function prewarmDeclaration(
  settings: AppSettings,
  targetId: string,
  cwd: string,
  availability?: Parameters<typeof terminalAgents>[2],
): PrewarmDeclaration {
  if (settings.terminalPrewarm?.[targetId] !== true) return { cwd, shell: false, agents: [] }
  // 未安装的 Agent 预热只会反复启动失败，跳过。
  const agents = terminalAgents(settings, targetId, availability)
    .filter((agent) => prefersTerminal(settings, targetId, agent))
    .map((agent) => terminalAgentLaunch(settings, targetId, { kind: agent }))
  return { cwd, shell: true, agents }
}

function declare(targetId: string, declaration: PrewarmDeclaration): void {
  // 旧版 Server 不支持预热时静默忽略，不影响正常打开终端。
  void serverCall(targetId, 'term.prewarm', declaration).catch(() => {})
}

export function useTerminalPrewarm(): void {
  const targetId = useCodex((state) => state.currentTargetId)
  const cwd = useCodex((state) => state.currentCwd)
  const ready = useTargets((state) => targetId ? state.states[targetId]?.state === 'ready' : false)
  const settings = useSettings((state) => state.settings)
  // 主控权限保存后重新声明，具体权限仍由 backend 决定。
  const coordinator = useDelegation((state) => !!targetId &&
    (state.savedCoordinatorTargets === 'all' || state.savedCoordinatorTargets.includes(targetId)))
  const availability = useCodex((state) => targetId ? state.agents[targetId] : undefined)
  const enabled = !!targetId && settings.terminalPrewarm?.[targetId] === true
  const key = targetId && cwd && ready ? JSON.stringify(prewarmDeclaration(settings, targetId, cwd, availability)) : null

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
  }, [targetId, cwd, key, enabled, coordinator])
}
