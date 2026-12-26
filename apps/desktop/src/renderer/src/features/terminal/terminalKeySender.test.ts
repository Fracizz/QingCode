import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTerminalKeySender } from './terminalKeySender'

function setup(accept: (text: string) => Promise<boolean> = async () => true) {
  const written: string[] = []
  const writable = { value: true }
  const sender = createTerminalKeySender({
    write: (text) => {
      written.push(text)
      return accept(text)
    },
    canWrite: () => writable.value,
    enterDelayMs: 250,
  })
  return { sender, written, writable }
}

describe('createTerminalKeySender', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('文本立即发送，收到确认后才延迟发送回车', async () => {
    let confirm!: (accepted: boolean) => void
    const { sender, written } = setup((text) => text === 'ls' ? new Promise((resolve) => { confirm = resolve }) : Promise.resolve(true))
    expect(sender.send({ text: 'ls', enter: true })).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(written).toEqual(['ls'])
    confirm(true)
    await vi.advanceTimersByTimeAsync(249)
    expect(written).toEqual(['ls'])
    await vi.advanceTimersByTimeAsync(1)
    expect(written).toEqual(['ls', '\r'])
  })

  it('正文被拒时不发回车，下一次手动触发仍可发送', async () => {
    const { sender, written } = setup(async (text) => text !== 'blocked')
    sender.send({ text: 'blocked', enter: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(written).toEqual(['blocked'])
    sender.send({ text: 'ok', enter: true })
    await vi.advanceTimersByTimeAsync(250)
    expect(written).toEqual(['blocked', 'ok', '\r'])
  })

  it('连续触发时第二个键排在第一个键的回车之后', async () => {
    const { sender, written } = setup()
    sender.send({ text: 'echo a', enter: true })
    sender.send({ text: 'echo b', enter: true })
    sender.send({ text: 'x', enter: false })
    expect(written).toEqual(['echo a'])
    await vi.advanceTimersByTimeAsync(250)
    expect(written).toEqual(['echo a', '\r', 'echo b'])
    await vi.advanceTimersByTimeAsync(250)
    expect(written).toEqual(['echo a', '\r', 'echo b', '\r', 'x'])
  })

  it('不需要回车的键连续发送', async () => {
    const { sender, written } = setup()
    sender.send({ text: 'a', enter: false })
    sender.send({ text: 'b', enter: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(written).toEqual(['a', 'b'])
  })

  it('不可写或文本为空时拒绝，等待中变为不可写则丢弃余下部分', async () => {
    const { sender, written, writable } = setup()
    expect(sender.send({ text: '', enter: true })).toBe(false)
    sender.send({ text: 'a', enter: true })
    sender.send({ text: 'b', enter: true })
    writable.value = false
    await vi.advanceTimersByTimeAsync(250)
    expect(written).toEqual(['a'])
    expect(sender.send({ text: 'c', enter: false })).toBe(false)
  })

  it.each([0, 100])('cancel 丢弃回车和排队的键，忽略旧连接迟到的回执（等待 %d ms）', async (ms) => {
    const { sender, written } = setup()
    sender.send({ text: 'a', enter: true })
    sender.send({ text: 'b', enter: false })
    if (ms) await vi.advanceTimersByTimeAsync(ms)
    sender.cancel()
    sender.send({ text: 'c', enter: false })
    await vi.advanceTimersByTimeAsync(500)
    expect(written).toEqual(['a', 'c'])
  })
})
