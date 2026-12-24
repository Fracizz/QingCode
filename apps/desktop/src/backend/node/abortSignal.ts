// 网关代码用到 AbortSignal.any（Node 18.17 / 20.3 起），目标机的 Node 可能更旧。
export function ensureAbortSignalAny(target: { any?: (signals: AbortSignal[]) => AbortSignal } = AbortSignal): void {
  target.any ??= (signals) => {
    const controller = new AbortController()
    const listeners: Array<() => void> = []
    const abort = (source: AbortSignal): void => {
      for (const remove of listeners.splice(0)) remove()
      controller.abort(source.reason)
    }
    for (const signal of signals) {
      if (signal.aborted) {
        abort(signal)
        break
      }
      const listener = (): void => abort(signal)
      signal.addEventListener('abort', listener, { once: true })
      listeners.push(() => signal.removeEventListener('abort', listener))
    }
    return controller.signal
  }
}
