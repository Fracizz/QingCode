import { useEffect, useRef, useState } from 'react'
import { useApp } from './store'

/** 连接正常过之后，失联持续这么久才提示（参考 Orca 手机版 calm-connection-state）。 */
export const CALM_REVEAL_MS = 5000
/** 启动后还没连上过时尽快提示，只留出系统刚唤醒、网络状态尚未更新的时间。 */
export const CALM_FIRST_REVEAL_MS = 1500
/** 提示一旦出现至少停留这么久，避免一闪而过。 */
export const CALM_HOLD_MS = 2000

/**
 * 「平静」的连接提示：切后台回来、网络抖一下自动重连成功时不打扰用户。
 * foregroundSince 是本次回到前台的时间，后台为 null。锁屏期间的失联不计时，回到前台重新等待，
 * 锁屏前或后台里留下的提示也不再沿用。
 */
export function useCalmWarning(warning: string | null, everConnected: boolean, foregroundSince: number | null): string | null {
  const [revealed, setRevealed] = useState<{ text: string; since: number } | null>(null)
  const shown = revealed !== null && revealed.since === foregroundSince ? revealed.text : null
  const shownAt = useRef(0)
  const latest = useRef(warning)
  latest.current = warning
  const active = warning !== null

  useEffect(() => {
    if (foregroundSince === null) return
    if (active) {
      if (shown !== null) return
      const timer = window.setTimeout(() => {
        shownAt.current = Date.now()
        if (latest.current !== null) setRevealed({ text: latest.current, since: foregroundSince })
      }, everConnected ? CALM_REVEAL_MS : CALM_FIRST_REVEAL_MS)
      return () => window.clearTimeout(timer)
    }
    if (shown === null) return
    const timer = window.setTimeout(() => setRevealed(null), Math.max(0, CALM_HOLD_MS - (Date.now() - shownAt.current)))
    return () => window.clearTimeout(timer)
  }, [active, shown, everConnected, foregroundSince])

  // 已显示时文案随最新错误更新；失联结束后在停留期内保留最后一条。
  return shown === null ? null : warning ?? shown
}

/** 当前电脑的失联提示，全局横幅和覆盖在其上的终端页共用。 */
export function useConnectionWarning(): string | null {
  const activeId = useApp((s) => s.activeId)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const foregroundSince = useApp((s) => s.foregroundSince)
  const warning = useApp((s) => s.activeId && !s.needsRepair[s.activeId] ? s.eventsError : null)
  // 记录当前电脑本次是否连上过：连上过的短暂失联多等一会儿再提示。
  const [connectedDesktop, setConnectedDesktop] = useState<string | null>(null)
  useEffect(() => { if (eventsConnected && activeId) setConnectedDesktop(activeId) }, [eventsConnected, activeId])
  return useCalmWarning(warning, connectedDesktop !== null && connectedDesktop === activeId, foregroundSince)
}

/** 刚从后台回来、仍在自动接回的这几秒，状态文字不按断线显示。 */
export function useResumeGrace(): boolean {
  const since = useApp((s) => s.foregroundSince)
  const [endedSince, setEndedSince] = useState<number | null>(null)
  useEffect(() => {
    if (!since) return
    const timer = window.setTimeout(() => setEndedSince(since), Math.max(0, since + CALM_REVEAL_MS - Date.now()))
    return () => window.clearTimeout(timer)
  }, [since])
  return !!since && endedSince !== since
}
