import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react'

export function useTerminalDraftInput(text: string, open: boolean, enterSends: boolean, submit: () => Promise<void>) {
  const input = useRef<HTMLTextAreaElement>(null)
  const onKeyDown = useTerminalEnter(input, open, enterSends, submit)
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

export function useTerminalEnter(input: RefObject<HTMLTextAreaElement | null>, open: boolean, enterSends: boolean, submit: () => Promise<void>) {
  const lineBreakKey = useRef(false)
  const submitRef = useRef(submit)
  submitRef.current = submit

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // 默认回车换行、Ctrl/⌘+Enter 发送；设置为「回车发送」后 Shift+Enter 换行。
    lineBreakKey.current = false
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    if (event.shiftKey || event.altKey || (!event.ctrlKey && !event.metaKey && !enterSends)) {
      lineBreakKey.current = true
      return
    }
    event.preventDefault()
    if (!event.repeat) void submit()
  }

  useEffect(() => {
    const area = input.current
    // CodeMirror 编辑时监听外层，兼容旧 WebView 原生输入框。
    const node = area?.parentElement?.hasAttribute('data-atomic-composer') ? area.parentElement : area
    if (!node || !enterSends) return
    // 安卓有些输入法的回车 keydown 只报 229，需要从 beforeinput 识别回车。
    const onBeforeInput = (event: InputEvent) => {
      const allowBreak = lineBreakKey.current
      lineBreakKey.current = false
      if ((event.inputType !== 'insertLineBreak' && event.inputType !== 'insertParagraph') || event.isComposing || allowBreak) return
      event.preventDefault()
      void submitRef.current()
    }
    node.addEventListener('beforeinput', onBeforeInput, true)
    return () => node.removeEventListener('beforeinput', onBeforeInput, true)
  }, [input, open, enterSends])

  return onKeyDown
}
