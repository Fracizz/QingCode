// 快捷键栏发送队列：回车与文本间隔发送，连续触发的多个键按顺序排队，
// 避免第二个键的文本插到第一个键的回车之前（如 `echo aecho b` 再连按两次回车）。

export type TerminalKeyInput = { text: string; enter: boolean }

export type TerminalKeySender = {
  /** 入队一次发送；不可写或文本为空时返回 false。 */
  send: (input: TerminalKeyInput) => boolean
  /** 断线、重连或卸载时丢弃尚未发送的部分。 */
  cancel: () => void
}

export function createTerminalKeySender(options: {
  write: (text: string) => void
  canWrite: () => boolean
  enterDelayMs: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}): TerminalKeySender {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  let queue: TerminalKeyInput[] = []
  let timer: unknown
  let waiting = false

  const cancel = () => {
    queue = []
    if (waiting) clearTimer(timer)
    waiting = false
  }

  const flush = () => {
    while (queue.length) {
      if (!options.canWrite()) return cancel()
      const item = queue.shift()!
      options.write(item.text)
      if (item.enter) {
        waiting = true
        timer = setTimer(() => {
          waiting = false
          if (!options.canWrite()) return cancel()
          options.write('\r')
          flush()
        }, options.enterDelayMs)
        return
      }
    }
  }

  return {
    send: (input) => {
      if (!input.text || !options.canWrite()) return false
      queue.push(input)
      // 前一个键的回车还在等待时只入队，由回车发出后继续。
      if (!waiting) flush()
      return true
    },
    cancel,
  }
}
