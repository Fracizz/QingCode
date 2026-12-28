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
  write: (text: string) => Promise<boolean>
  canWrite: () => boolean
  enterDelayMs: number
}): TerminalKeySender {
  const queue: TerminalKeyInput[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let waiting = false
  let generation = 0

  const cancel = () => {
    ++generation
    queue.length = 0
    clearTimeout(timer)
    waiting = false
  }

  const flush = async () => {
    const current = generation
    waiting = true
    while (queue.length) {
      if (!options.canWrite()) return cancel()
      const item = queue.shift()!
      // 目标拒绝正文时不能再单独写入回车；重连前的迟到回执也不能驱动新队列。
      const accepted = await options.write(item.text)
      if (current !== generation) return
      if (!accepted) return cancel()
      if (item.enter) {
        timer = setTimeout(() => {
          queue.unshift({ text: '\r', enter: false })
          void flush()
        }, options.enterDelayMs)
        return
      }
    }
    waiting = false
  }

  return {
    send: (input) => {
      if (!input.text || !options.canWrite()) return false
      queue.push(input)
      // 前一个键的回车还在等待时只入队，由回车发出后继续。
      if (!waiting) void flush()
      return true
    },
    cancel,
  }
}
