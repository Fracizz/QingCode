import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react'

export function useTerminalDraftInput(text: string, open: boolean, enterSends: boolean, submit: () => Promise<void>) {
  const input = useRef<HTMLTextAreaElement>(null)
  const lineBreakKey = useRef(false)
  const submitRef = useRef(submit)
  submitRef.current = submit

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 默认回车换行、Ctrl/⌘+Enter 发送；设置为「回车发送」后 Shift+Enter 换行。
    lineBreakKey.current = false
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    if (event.shiftKey || event.altKey || (!event.ctrlKey && !event.metaKey && !enterSends)) {
      lineBreakKey.current = true
      return
    }
    event.preventDefault()
    void submit()
  }

  useEffect(() => {
    const node = input.current
    if (!node || !enterSends) return
    // 安卓有些输入法的回车 keydown 只报 229，需要从 beforeinput 识别回车。
    const onBeforeInput = (event: InputEvent) => {
      const allowBreak = lineBreakKey.current
      lineBreakKey.current = false
      if (event.inputType !== 'insertLineBreak' || event.isComposing || allowBreak) return
      event.preventDefault()
      void submitRef.current()
    }
    node.addEventListener('beforeinput', onBeforeInput)
    return () => node.removeEventListener('beforeinput', onBeforeInput)
  }, [open, enterSends])

  useLayoutEffect(() => {
    const node = input.current
    if (!node || globalThis.CSS?.supports('field-sizing', 'content')) return
    // 旧 WebView 通过 scrollHeight 实现多行伸缩，最大行数仍由样式控制。
    const scrollTop = node.scrollTop
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
    node.scrollTop = scrollTop
  }, [text, open])

  return { input, onKeyDown }
}
