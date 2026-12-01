import { expect, it, vi } from 'vitest'
import type { CodexRpcLike } from './api'
import { createSlashCommandCache } from './slashCommandCache'

function makeRpc() {
  const request = vi.fn<() => Promise<unknown>>().mockResolvedValue({ commands: [{ name: 'review' }] })
  return { rpc: { request } as unknown as CodexRpcLike, request }
}

it('同一会话合并在途读取并复用最近结果，到期或连接改变时重读', async () => {
  const cache = createSlashCommandCache()
  const { rpc, request } = makeRpc()
  const other = makeRpc()
  const listener = vi.fn()
  const off = cache.subscribe(listener)
  vi.useFakeTimers()
  try {
    const attached = cache.load(rpc, 'thread', 'idle', true)
    expect(cache.load(rpc, 'thread', 'idle')).toBe(attached)
    expect(cache.load(rpc, 'thread', 'idle', true)).toBe(attached)
    await attached
    expect(listener).toHaveBeenCalledTimes(1)
    expect(cache.items(rpc, 'thread')).toEqual([{ name: 'review', description: '' }])
    expect(cache.items(other.rpc, 'thread')).toBeUndefined()
    expect(cache.items(rpc, 'another')).toBeUndefined()
    await cache.load(rpc, 'thread', 'idle')
    expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/commands/list', { threadId: 'thread' })

    off()
    await cache.load(other.rpc, 'thread', 'idle')
    expect(other.request).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(15_000)
    await cache.load(rpc, 'thread', 'idle')
    expect(request).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('会话载入和轮次结束可重读，旧回包不覆盖新命令，失败可重试', async () => {
  const cache = createSlashCommandCache()
  const { rpc, request } = makeRpc()
  let finishOpening!: (result: unknown) => void
  request.mockReturnValueOnce(new Promise((resolve) => { finishOpening = resolve }))
  const first = cache.load(rpc, 'thread', 'opening', true)
  await cache.load(rpc, 'thread', 'running', true)
  finishOpening({ commands: [] })
  await first
  expect(cache.items(rpc, 'thread')).toEqual([{ name: 'review', description: '' }])

  request.mockRejectedValueOnce(new Error('transient'))
  await cache.load(rpc, 'thread', 'idle', true)
  expect(cache.items(rpc, 'thread')).toHaveLength(1)
  request.mockResolvedValueOnce({ commands: [{ name: 'deploy' }] })
  await cache.load(rpc, 'thread', 'idle')
  expect(cache.items(rpc, 'thread')).toEqual([{ name: 'deploy', description: '' }])
  expect(request).toHaveBeenCalledTimes(4)
})
