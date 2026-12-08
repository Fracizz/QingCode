// Agent 终端空闲休眠：按连接把设置的分钟数下发给目标 daemon，由 daemon 计时并结束空闲的 CLI。
// daemon 未收到设置时按默认 30 分钟；连接每次就绪（含重连、daemon 重启）都重新下发。
import { useEffect } from 'react'
import type { AppSettings } from '../../../../shared/backendApi'
import { terminalHibernateMinutes } from '../../../../shared/terminalHibernate'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { serverCall } from '../workspace/serverCall'

/** 已下发到各连接的值：同一次就绪期间不重复调用。 */
const sent = new Map<string, number>()

/** 就绪连接 → 下发的毫秒数；用作 effect 依赖的稳定键。 */
export function hibernatePlan(settings: AppSettings, readyTargets: readonly string[]): Record<string, number> {
  return Object.fromEntries(readyTargets.map((targetId) => [targetId, terminalHibernateMinutes(settings, targetId) * 60_000]))
}

export function useTerminalHibernate(): void {
  const settings = useSettings((state) => state.settings)
  const loaded = useSettings((state) => state.loaded)
  const ready = useTargets((state) => Object.entries(state.states)
    .filter(([, value]) => value.state === 'ready').map(([targetId]) => targetId).sort().join('\n'))
  // 设置未读完时不下发，避免把用户关闭的连接先按默认值打开。
  const key = loaded ? JSON.stringify(hibernatePlan(settings, ready ? ready.split('\n') : [])) : null

  useEffect(() => {
    if (!key) return
    const plan = JSON.parse(key) as Record<string, number>
    for (const [targetId, idleMs] of Object.entries(plan)) {
      if (sent.get(targetId) === idleMs) continue
      sent.set(targetId, idleMs)
      // 旧版 Server 不支持休眠时静默忽略；失败后下次就绪再试。
      void serverCall(targetId, 'term.hibernate', { idleMs }).catch(() => sent.delete(targetId))
    }
    // 断开的连接下次就绪需要重新下发（daemon 可能已重启）。
    for (const targetId of [...sent.keys()]) if (!(targetId in plan)) sent.delete(targetId)
  }, [key])
}
