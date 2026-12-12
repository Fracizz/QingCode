import { useEffect, useRef, useState } from 'react'
import { canReadAloud, dictationEngine, listen, readAloud, type DictationState } from '@qn/codex-client/browser/voice'

export function useDictation() {
  const [state, setState] = useState<DictationState | null>(null)
  const request = useRef<ReturnType<typeof listen> | null>(null)
  const Engine = dictationEngine()
  const close = () => {
    request.current?.cancel()
    request.current = null
    setState(null)
  }
  const open = state !== null
  useEffect(() => {
    if (!open) return
    const hide = () => { if (document.hidden) close() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      request.current?.cancel()
    }
  }, [open])
  if (!Engine) return null
  return {
    state, close,
    open: () => setState({ text: '', listening: false }),
    start: () => {
      request.current?.cancel()
      request.current = listen(Engine, setState)
    },
    stop: () => request.current?.stop(),
  }
}

export function useReadAloud(text: string) {
  const [reading, setReading] = useState(false)
  const [error, setError] = useState<string>()
  const stop = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (!reading) return
    const hide = () => { if (document.hidden) stop.current?.() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      stop.current?.()
    }
  }, [reading, text])
  if (!canReadAloud()) return null
  return {
    reading, error,
    toggle: (plain: string) => {
      if (reading) return stop.current?.()
      setReading(true)
      setError(undefined)
      stop.current = readAloud(plain, (message) => {
        setReading(false)
        setError(message)
      })
    },
  }
}
