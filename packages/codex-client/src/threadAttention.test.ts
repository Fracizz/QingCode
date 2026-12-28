import { expect, it } from 'vitest'
import { attentionStatus, createThreadAttentionCache } from './threadAttention'

const entry = { agent: 'codex', threadId: 'thread', at: 100, questions: 1, approvals: 0, failed: false } as const

it('刷新途中收到的删除与更新优先于旧快照，隔离不同主机', async () => {
  const cache = createThreadAttentionCache()
  let arrive!: (value: unknown) => void
  const waiting = cache.refresh('remote', () => new Promise((resolve) => { arrive = resolve }))
  await cache.refresh('local', async () => ({ threads: [entry] }))
  cache.observe('remote', { ...entry, entry: null })
  const current = { ...entry, agent: 'claude', failed: true, failedAt: 101, at: 101 }
  cache.observe('remote', { ...current, entry: current })
  expect(cache.hasSnapshot('remote')).toBe(false)
  arrive({ threads: [entry] })
  await waiting
  expect(cache.hasSnapshot('remote')).toBe(true)
  expect(cache.getSnapshot()).toEqual({ local: [entry], remote: [current] })
  expect(attentionStatus(entry, 'pending')).toBe('pending')
  const interrupted = { ...current, questions: 0, interrupted: true }
  cache.observe('remote', { ...interrupted, entry: interrupted })
  expect(attentionStatus(cache.getSnapshot().remote![0], 'unread')).toBe('interrupted')
  expect(attentionStatus({ ...interrupted, agent: 'claude', interrupted: undefined }, 'unread')).toBe('failed')
})

it('服务重启后旧请求回包不会覆盖同一主机的新数据', async () => {
  const cache = createThreadAttentionCache()
  let arrive!: (value: unknown) => void
  const previous = cache.refresh('desktop', () => new Promise((resolve) => { arrive = resolve }))
  cache.disconnect('desktop')
  await cache.refresh('desktop', async () => ({ threads: [] }))
  arrive({ threads: [entry] })
  await previous
  expect(cache.getSnapshot()).toEqual({ desktop: [] })
  expect(cache.hasSnapshot('desktop')).toBe(true)
  cache.disconnect('desktop')
  expect(cache.hasSnapshot('desktop')).toBe(false)
})

it('关闭的提问随列表和变化同步，旧请求的列表不丢掉途中的变化，未变化时引用稳定', async () => {
  const cache = createThreadAttentionCache()
  const address = { agent: 'codex', threadId: 'thread' } as const
  let arrive!: (value: unknown) => void
  const waiting = cache.refresh('local', () => new Promise((resolve) => { arrive = resolve }))
  cache.observe('local', { ...address, entry: null, dismissed: ['a', 'b'] })
  arrive({ threads: [], dismissed: [{ ...address, dismissed: ['a'] }, { ...address, threadId: 'other', dismissed: ['c'] }] })
  await waiting
  const before = cache.dismissedQuestions('local', address)
  expect(before).toEqual(['a', 'b'])
  cache.observe('local', { ...address, threadId: 'other', entry: null })
  expect(cache.dismissedQuestions('local', address)).toBe(before)
  cache.dismiss('local', address, ['b', 'd'])
  expect(cache.dismissedQuestions('local', address)).toEqual(['a', 'b', 'd'])
  expect(cache.dismissedQuestions('local', { ...address, threadId: 'other' })).toEqual(['c'])
  await cache.refresh('local', async () => ({ threads: [] }))
  expect(cache.dismissedQuestions('local', address)).toEqual([])
})
