import { describe, expect, it, vi } from 'vitest'
import { createOpenCodeGoReader, parseOpenCodeGoUsage } from './openCodeGo'
import { createPiHost } from './host'

describe('pi OpenCode Go', () => {
  it('只保留窗口数值、限额状态和秒级重置时间，0% 有效', () => {
    expect(parseOpenCodeGoUsage({ usage: {
      rolling: { status: 'ok', percent: 0, resetsAt: '2026-12-28T10:11:59.000Z', other: 'ignore' },
      weekly: { status: 'rate-limited', percent: 99 },
      monthly: { status: 'ok', percent: 34, resetsAt: 'invalid' },
    } })).toEqual({ windows: [
      { period: 'rolling', usedPercent: 0, limited: false, resetsAt: Date.parse('2026-12-28T10:11:59Z') / 1000 },
      { period: 'weekly', usedPercent: 99, limited: true, resetsAt: null },
      { period: 'monthly', usedPercent: 34, limited: false, resetsAt: null },
    ] })
  })

  it('损坏的窗口不补零，也不转发错误原文', () => {
    expect(parseOpenCodeGoUsage({ error: 'sensitive', usage: { weekly: { percent: -1 }, rolling: { percent: '10' } } }))
      .toEqual({ error: 'empty' })
  })

  it('同一提供方的并发请求合并，刷新和不同提供方各自读取', async () => {
    const run = vi.fn(async () => { throw new Error('sensitive') })
    const read = createOpenCodeGoReader(run)
    const pi = { command: 'pi', args: [], path: 'pi', shell: false, version: '1.12.0' }
    const result = read(pi, 'opencode-go')
    expect(read(pi, 'opencode-go')).toBe(result)
    expect(read(pi, 'opencode-go-zen')).not.toBe(result)
    expect(await result).toEqual({ error: 'unavailable' })
    await read(pi, 'opencode-go')
    expect(run).toHaveBeenCalledTimes(3)
    expect(await createOpenCodeGoReader()({ ...pi, version: '1.5.0' }, 'opencode-go')).toEqual({ error: 'unsupported' })
  })

  it.runIf(process.env.QN_TEST_OPENCODE_GO === '1')('本机 pi 实际额度查询', async () => {
    const replies: unknown[] = []
    const host = createPiHost({
      send: (_, message) => { if (message.t === 'codex.recv') replies.push(message.msg) },
      log: vi.fn(), broadcastRecv: vi.fn(), broadcastEvt: vi.fn(),
    })
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 'usage', method: 'qingcode/pi/quota/read', params: { provider: 'opencode-go-zen' } })
      await expect.poll(() => replies.length, { timeout: 14000 }).toBe(1)
      expect(replies[0]).toMatchObject({ id: 'usage', result: { windows: [
        { period: 'rolling' }, { period: 'weekly' }, { period: 'monthly' },
      ] } })
    } finally {
      host.shutdown()
    }
  }, 20000)
})
