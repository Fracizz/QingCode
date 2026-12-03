const stack: Array<() => void> = []
const listeners = new Set<() => void>()

export function registerBackHandler(close: () => void): () => void {
  stack.push(close)
  for (const listener of listeners) listener()
  return () => {
    const index = stack.lastIndexOf(close)
    if (index < 0) return
    stack.splice(index, 1)
    for (const listener of listeners) listener()
  }
}

export function getBackHandlerCount(): number {
  return stack.length
}

export function onBackStackChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function closeTopSheet(): boolean {
  const close = stack.at(-1)
  if (!close) return false
  close()
  return true
}
