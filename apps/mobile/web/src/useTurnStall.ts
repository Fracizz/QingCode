import { useCallback, useSyncExternalStore } from 'react'
import { subscribeToTurnStall, turnStall, turnStallLabel, type ThreadView } from '@qn/codex-client'

/** 当前轮次长时间没有进展时的提示，未到时间返回 null。 */
export function useTurnStall(view: ThreadView | undefined, ready: boolean): string | null {
  const stall = turnStall(view, ready)
  const deadline = stall?.deadline
  const subscribe = useCallback((notify: () => void) => subscribeToTurnStall(deadline, notify), [deadline])
  return useSyncExternalStore(subscribe, () => turnStallLabel(stall))
}
