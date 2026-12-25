import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ignoreReplacedStopClick } from '@qn/codex-client'

export function useStopSendGuard(scope: string, running: boolean, stopInPrimarySlot: boolean, touchOnly = false) {
  const previous = useRef({ scope, running, stopInPrimarySlot })
  const stopped = useRef(false)
  const endedAt = useRef(-Infinity)
  const press = useRef<{ kind: string; guarded: boolean } | null>(null)
  useLayoutEffect(() => {
    const before = previous.current
    if (before.scope !== scope || running && !before.running) {
      stopped.current = false
      endedAt.current = -Infinity
      press.current = null
    } else if (before.stopInPrimarySlot && !stopInPrimarySlot && !running) {
      endedAt.current = performance.now()
    }
    previous.current = { scope, running, stopInPrimarySlot }
  }, [scope, running, stopInPrimarySlot])
  return {
    markStop: () => { stopped.current = true },
    pointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      const kind = event.pointerType
      const pointer = !touchOnly || kind === 'touch' || kind === 'pen'
      press.current = { kind, guarded: ignoreReplacedStopClick(performance.now() - endedAt.current, stopped.current, pointer) }
    },
    ignore: (event: MouseEvent<HTMLButtonElement>) => {
      const native = event.nativeEvent as PointerEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }
      const pressed = press.current
      press.current = null
      const kind = native.pointerType || pressed?.kind
      const pointer = event.detail > 0 && (!touchOnly || kind === 'touch' || kind === 'pen' ||
        native.sourceCapabilities?.firesTouchEvents === true)
      return pointer && (!!pressed?.guarded || ignoreReplacedStopClick(performance.now() - endedAt.current, stopped.current, pointer))
    },
  }
}
