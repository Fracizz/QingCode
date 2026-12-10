import { describe, expect, it } from 'vitest'
import { createTerminalKeySender } from './terminalKeySender'

function setup(writable = { value: true }) {
  const written: string[] = []
  const timers: Array<() => void> = []
  const sender = createTerminalKeySender({
    write: (text) => written.push(text),
    canWrite: () => writable.value,
    enterDelayMs: 250,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => { timers.length = 0 },
  })
  const tick = () => timers.shift()?.()
  return { sender, written, timers, tick, writable }
}

describe('createTerminalKeySender', () => {
  it('文本立即发送，回车延迟发送', () => {
    const { sender, written, tick } = setup()
    expect(sender.send({ text: 'ls', enter: true })).toBe(true)
    expect(written).toEqual(['ls'])
    tick()
    expect(written).toEqual(['ls', '\r'])
  })

  it('连续触发时第二个键排在第一个键的回车之后', () => {
    const { sender, written, tick } = setup()
    sender.send({ text: 'echo a', enter: true })
    sender.send({ text: 'echo b', enter: true })
    sender.send({ text: 'x', enter: false })
    expect(written).toEqual(['echo a'])
    tick()
    expect(written).toEqual(['echo a', '\r', 'echo b'])
    tick()
    expect(written).toEqual(['echo a', '\r', 'echo b', '\r', 'x'])
  })

  it('不需要回车的键连续发送', () => {
    const { sender, written } = setup()
    sender.send({ text: 'a', enter: false })
    sender.send({ text: 'b', enter: false })
    expect(written).toEqual(['a', 'b'])
  })

  it('不可写或文本为空时拒绝；等待中变为不可写则丢弃余下部分', () => {
    const { sender, written, tick, writable } = setup()
    expect(sender.send({ text: '', enter: true })).toBe(false)
    sender.send({ text: 'a', enter: true })
    sender.send({ text: 'b', enter: true })
    writable.value = false
    tick()
    expect(written).toEqual(['a'])
    expect(sender.send({ text: 'c', enter: false })).toBe(false)
  })

  it('cancel 丢弃待发的回车和排队的键', () => {
    const { sender, written, timers } = setup()
    sender.send({ text: 'a', enter: true })
    sender.send({ text: 'b', enter: false })
    sender.cancel()
    expect(timers).toHaveLength(0)
    sender.send({ text: 'c', enter: false })
    expect(written).toEqual(['a', 'c'])
  })
})
