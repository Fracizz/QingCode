import { useCallback, useSyncExternalStore } from 'react'
import { subscribeToElapsedTick, turnElapsedDuration, turnElapsedLabel } from '@qn/codex-client'

/** 只有带计时起点的那一行订阅心跳，长会话不会整屏每秒重排。 */
function useElapsed(startedAtMs: number | undefined, read: (ms: number | undefined) => string | null) {
  const subscribe = useCallback(
    (notify: () => void) => startedAtMs === undefined ? () => {} : subscribeToElapsedTick(notify),
    [startedAtMs],
  )
  const snapshot = useCallback(() => read(startedAtMs), [read, startedAtMs])
  return useSyncExternalStore(subscribe, snapshot)
}

/** 本轮已用时，如「1m 47s」；没有起点时为 null。供进度行拼接。 */
export function useTurnElapsed(startedAtMs?: number): string | null {
  return useElapsed(startedAtMs, turnElapsedDuration)
}

/** 进度行已被思考行或回复预览占用时单独补一行，整轮计时不中断。 */
export function TurnElapsed({ startedAtMs }: { startedAtMs?: number }) {
  const label = useElapsed(startedAtMs, turnElapsedLabel)
  return label === null ? null
    : <div className="qn-message-activity text-ui leading-6 text-qn-muted" role="status">{label}</div>
}
