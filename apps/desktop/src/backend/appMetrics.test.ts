import { describe, expect, it } from 'vitest'
import { createParentPortAppMetrics } from './appMetrics'
import type { ParentPortLike } from './secretStore'

const usage = { cpu: 1, memory: 2, processes: 3 }

function fakePort(reply: (request: { type: string; id: string }) => unknown | undefined) {
  const listeners: Array<(e: { data: unknown }) => void> = []
  const sent: unknown[] = []
  const port: ParentPortLike = {
    postMessage(message) {
      sent.push(message)
      const response = reply(message as { type: string; id: string })
      if (response !== undefined) queueMicrotask(() => listeners.forEach((l) => l({ data: response })))
    },
    on(_event, listener) { listeners.push(listener); return port },
  }
  return { port, sent }
}

describe('createParentPortAppMetrics', () => {
  it('把请求发给 main 并返回汇总', async () => {
    const metrics = { main: usage, renderer: usage, other: usage }
    const { port, sent } = fakePort((req) => ({ type: 'app.metrics.result', id: req.id, ok: true, metrics }))
    expect(await createParentPortAppMetrics(port)()).toEqual(metrics)
    expect(sent).toEqual([{ type: 'app.metrics', id: expect.any(String) }])
  })

  it('main 返回错误时 reject，且忽略无关消息', async () => {
    const { port } = fakePort((req) => ({ type: 'app.metrics.result', id: req.id, ok: false, error: '无法读取应用资源占用' }))
    await expect(createParentPortAppMetrics(port)()).rejects.toThrow('无法读取应用资源占用')
  })

  it('没有 parentPort 时直接报不可用', async () => {
    await expect(createParentPortAppMetrics(null)()).rejects.toThrow()
  })
})
