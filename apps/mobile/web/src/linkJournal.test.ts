import { expect, it } from 'vitest'
import { parseLinkJournal } from './linkJournal'

it('只恢复最近 500 条定型连接日志，丢弃所有地址和任意字符串字段', () => {
  const entries = Array.from({ length: 505 }, (_, at) => ({
    at, route: 'hub', elapsedMs: 10, phase: 'disconnected', reason: 'peer_closed',
    token: 'secret', host: '192.168.0.10', text: 'message',
  }))
  const journal = parseLinkJournal(JSON.stringify(entries))
  expect(journal).toHaveLength(500)
  expect(journal[0]).toEqual({ at: 5, route: 'hub', elapsedMs: 10, phase: 'disconnected', reason: 'peer_closed' })
  expect(JSON.stringify(journal)).not.toMatch(/secret|192\.168|message/)
  expect(parseLinkJournal(JSON.stringify([{ ...entries[0], reason: 'raw error' }]))).toEqual([])
})
