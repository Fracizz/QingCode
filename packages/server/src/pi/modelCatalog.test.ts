import { expect, it, vi } from 'vitest'
import { PiModelCatalog } from './modelCatalog'
import { PiRpcProcess, type PiRpcOptions } from './rpc'

const pi = { command: 'pi', args: [], shell: false, path: 'pi', version: '1.6.1' }
const model = { provider: 'test', id: 'model', name: 'Test', reasoning: true }

function createRpc(options: PiRpcOptions = { command: pi, cwd: '/work', log: () => {} }) {
  const rpc = new PiRpcProcess(options)
  vi.spyOn(rpc, 'start').mockImplementation(() => {})
  const command = vi.spyOn(rpc, 'command')
  return { rpc, command }
}

it('默认模型或推理档位查询失败时仍返回已读取的模型', async () => {
  const probe = createRpc()
  const catalog = new PiModelCatalog(undefined, () => {}, () => {}, () => probe.rpc)
  probe.command.mockResolvedValueOnce({ success: true, data: { models: [model] } })
    .mockRejectedValueOnce(new Error('get_state 超时'))

  await expect(catalog.list(pi)).resolves.toMatchObject({ data: [{ model: 'test/model' }] })
  expect(probe.command.mock.calls.map(([method]) => method)).toEqual(['get_available_models', 'get_state'])

  const session = createRpc()
  session.command.mockResolvedValueOnce({ success: true, data: { models: [model] } })
    .mockResolvedValueOnce({ success: true, data: { model, thinkingLevel: 'high' } })
    .mockRejectedValueOnce(new Error('get_available_thinking_levels 超时'))

  await expect(catalog.list(pi, session.rpc)).resolves.toMatchObject({
    data: [{ model: 'test/model', isDefault: true, defaultReasoningEffort: 'high' }],
  })
})

it('正式会话返回空表且没有缓存时，使用无工具、无扩展的离线模型列表', async () => {
  const session = createRpc()
  session.command.mockResolvedValueOnce({ success: true, data: { models: [] } })
  const createProbe = vi.fn((options: PiRpcOptions) => {
    const probe = createRpc(options)
    probe.command.mockResolvedValueOnce({ success: true, data: { models: [model] } })
      .mockResolvedValueOnce({ success: true, data: {} })
    return probe.rpc
  })
  const catalog = new PiModelCatalog(undefined, () => {}, () => {}, createProbe)

  await expect(catalog.list(pi, session.rpc)).resolves.toMatchObject({ data: [{ model: 'test/model' }] })
  expect(createProbe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    extraArgs: ['--no-session', '--no-tools', '--no-extensions', '--offline'],
  }))
})

it('离线读取失败时让客户端收到错误，重试可以读到真实的空表', async () => {
  const failure = createRpc()
  failure.command.mockResolvedValueOnce({ success: false })
  const empty = createRpc()
  empty.command.mockResolvedValueOnce({ success: true, data: { models: [] } })
  const createProbe = vi.fn().mockReturnValueOnce(failure.rpc).mockReturnValueOnce(empty.rpc)
  const catalog = new PiModelCatalog(undefined, () => {}, () => {}, createProbe)

  await expect(catalog.list(pi)).rejects.toMatchObject({ code: -32603, message: '加载模型列表失败' })
  await expect(catalog.list(pi)).resolves.toEqual({ data: [], nextCursor: null })
  expect(createProbe).toHaveBeenCalledTimes(2)
})
