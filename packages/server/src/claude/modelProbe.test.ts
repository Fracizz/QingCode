import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'
import { ModelCache } from '../agentModelCache'
import { ClaudeModelCatalog } from './modelCatalog'
import { probeClaudeModels } from './modelProbe'

const MODELS = [{ value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }]
const names = (list: Record<string, unknown>) => (list.data as { displayName: string }[]).map((item) => item.displayName)

function catalog(probe: () => Promise<unknown[]>, cache = new ModelCache(undefined, 'claude', () => {})) {
  const onChange = vi.fn()
  return { cache, onChange, models: new ClaudeModelCatalog(cache, undefined, () => true, onChange, () => {}, async () => [], probe) }
}

it('探测不发送 prompt，关闭 hooks、MCP 与会话落盘，读完即关闭', async () => {
  const close = vi.fn()
  let seen: { prompt: AsyncIterable<never>; options: Options } | undefined
  const rows = await probeClaudeModels((params) => {
    seen = params
    return { supportedModels: async () => MODELS, close }
  }, '/bin/claude', { PATH: '/bin' })
  expect(rows).toEqual(MODELS)
  expect(close).toHaveBeenCalledOnce()
  expect(seen?.options).toMatchObject({
    settings: { disableAllHooks: true }, strictMcpConfig: true, tools: [], persistSession: false,
    env: { PATH: '/bin', DISABLE_AUTOUPDATER: '1' },
  })
  const sent: unknown[] = []
  for await (const message of seen!.prompt) sent.push(message)
  expect(sent).toEqual([])
})

it('CLI 不响应时超时并关闭进程', async () => {
  const close = vi.fn()
  await expect(probeClaudeModels(() => ({ supportedModels: () => new Promise(() => {}), close }), 'claude', {}, 5)).rejects.toThrow()
  expect(close).toHaveBeenCalledOnce()
})

it('没有缓存时等待探测结果，并发请求共用一次，有效期内不重复探测', async () => {
  const probe = vi.fn(async () => MODELS)
  const { models } = catalog(probe)
  const lists = await Promise.all([models.list(() => null), models.list(() => null)])
  expect(lists.map(names)).toEqual([['Opus 5.5'], ['Opus 5.5']])
  await models.list(() => null)
  expect(probe).toHaveBeenCalledOnce()
})

it('有缓存时先返回缓存，后台取到新表后通知客户端', async () => {
  const cache = new ModelCache(undefined, 'claude', () => {})
  cache.set(undefined, { data: [{ displayName: '旧模型' }], nextCursor: null })
  const { models, onChange } = catalog(async () => MODELS, cache)
  expect(names(await models.list(() => null))).toEqual(['旧模型'])
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(names(await models.list(() => null))).toEqual(['Opus 5.5'])
})

it('探测失败时回退内置表，短时间内不重试', async () => {
  const probe = vi.fn(async () => { throw new Error('失败') })
  const { models } = catalog(probe)
  expect(names(await models.list(() => null))).toContain('Fable 5.2')
  await models.list(() => null)
  expect(probe).toHaveBeenCalledOnce()
})
