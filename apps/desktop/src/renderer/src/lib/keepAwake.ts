// Agent 工作时阻止系统休眠：renderer 汇总运行状态，main 持有 powerSaveBlocker。
// 活跃期间每 2 分钟续租一次（main 侧 10 分钟没收到就自动释放）；转为空闲后延迟释放，避免轮次间隙反复开关。
import { useEffect } from 'react'
import { useSetting } from '../features/settings/settingsStore'
import { useAgentTerminals } from '../features/terminal/agentTerminals'
import { useCodex } from '../store/codex'

export const KEEP_AWAKE_RENEW_MS = 2 * 60_000
export const KEEP_AWAKE_RELEASE_DELAY_MS = 30_000

type ThreadsLike = Record<string, { state?: { threads?: Record<string, { status?: string } | undefined> } } | undefined>

/** 任一目标上有正在运行的对话轮次。 */
export function hasRunningThread(sessions: ThreadsLike): boolean {
  return Object.values(sessions).some((session) =>
    Object.values(session?.state?.threads ?? {}).some((thread) => thread?.status === 'running'))
}

/** 任一 Agent 终端正在工作。 */
export function hasBusyTerminal(busy: Record<string, Record<string, boolean> | undefined>): boolean {
  return Object.values(busy).some((terms) => Object.values(terms ?? {}).some(Boolean))
}

export function useKeepAwake(): void {
  const enabled = useSetting((settings) => settings.general.keepAwake)
  const running = useCodex((state) => hasRunningThread(state.sessions as ThreadsLike))
  const terminalBusy = useAgentTerminals((state) => hasBusyTerminal(state.busy))
  const active = enabled && (running || terminalBusy)
  useEffect(() => {
    const send = window.qn?.setKeepAwake
    if (!send) return
    if (active) {
      send(true)
      const renew = setInterval(() => send(true), KEEP_AWAKE_RENEW_MS)
      return () => clearInterval(renew)
    }
    // 关闭设置时立即释放；空闲时稍等，下一轮马上开始就不必释放。
    const release = setTimeout(() => send(false), enabled ? KEEP_AWAKE_RELEASE_DELAY_MS : 0)
    return () => clearTimeout(release)
  }, [active, enabled])
}
