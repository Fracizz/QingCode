import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

function liveSession(selected = model, thinkingLevel = 'high') {
  const session = createRpc()
  session.command.mockImplementation(async (method) => {
    if (method === 'get_available_models') return { success: true, data: { models: [selected] } }
    if (method === 'get_state') return { success: true, data: { model: selected, thinkingLevel } }
    return { success: true, data: { levels: ['off', 'low', 'high'] } }
  })
  return session
}

it('同一会话合并在途读取，完整模型表在 15 秒内复用，重新就绪时重读', async () => {
  const notify = vi.fn()
  const catalog = new PiModelCatalog(undefined, () => {}, notify)
  const session = liveSession()
  vi.useFakeTimers()
  try {
    const first = catalog.list(pi, session.rpc)
    const ready = catalog.read(session.rpc, pi.path, true)
    const complete = await first
    expect(await ready).toEqual(complete)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(session.command.mock.calls.map(([method]) => method)).toEqual(['get_available_models', 'get_state', 'get_available_thinking_levels'])

    vi.advanceTimersByTime(14_999)
    expect(await catalog.list(pi, session.rpc)).toEqual(complete)
    expect(session.command).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1)
    expect(await catalog.list(pi, session.rpc)).toEqual(complete)
    expect(session.command).toHaveBeenCalledTimes(6)
    expect(await catalog.read(session.rpc, pi.path, true)).toEqual(complete)
    expect(session.command).toHaveBeenCalledTimes(9)
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('不同会话各自读取，重启前的迟到模型表不会覆盖当前结果', async () => {
  const notify = vi.fn()
  const catalog = new PiModelCatalog(undefined, () => {}, notify)
  const previous = liveSession()
  let finish!: (result: { success: boolean; data: object }) => void
  previous.command.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  const oldRead = catalog.read(previous.rpc, pi.path, true)
  const current = liveSession({ ...model, id: 'new' }, 'low')

  await expect(catalog.read(current.rpc, pi.path, true)).resolves.toMatchObject({
    data: [{ model: 'test/new', defaultReasoningEffort: 'low' }],
  })
  catalog.close()
  const restarted = liveSession({ ...model, id: 'restart' })
  const updated = await catalog.read(restarted.rpc, pi.path, true)
  expect(updated).toMatchObject({ data: [{ model: 'test/restart' }] })
  finish({ success: true, data: { models: [model] } })
  await expect(oldRead).resolves.toMatchObject({ data: [{ model: 'test/model' }] })
  expect(await catalog.list(pi)).toEqual(updated)
  expect(notify).toHaveBeenCalledTimes(2)
})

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
  session.command.mockResolvedValueOnce({ success: true, data: { models: [model] } })
    .mockResolvedValueOnce({ success: true, data: { model, thinkingLevel: 'low' } })
    .mockResolvedValueOnce({ success: true, data: { levels: ['off', 'low'] } })
  await expect(catalog.list(pi, session.rpc)).resolves.toMatchObject({
    data: [{ model: 'test/model', isDefault: true, defaultReasoningEffort: 'low' }],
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

it('活动进程临时返回空表时保留上次有效模型供两端读取', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'qn-pi-model-fallback-'))
  const session = liveSession()
  const createProbe = vi.fn()
  const catalog = new PiModelCatalog(stateDir, () => {}, () => {}, createProbe)
  try {
    const lastGood = await catalog.list(pi, session.rpc)
    catalog.invalidate(session.rpc)
    session.command.mockResolvedValueOnce({ success: true, data: { models: [] } })

    expect(await catalog.list(pi, session.rpc)).toEqual(lastGood)
    const restarted = new PiModelCatalog(stateDir, () => {}, () => {}, createProbe)
    expect(await restarted.list(pi)).toEqual(lastGood)
    expect(createProbe).not.toHaveBeenCalled()
    expect(session.command.mock.calls.map(([method]) => method)).toEqual([
      'get_available_models', 'get_state', 'get_available_thinking_levels', 'get_available_models',
    ])
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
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

it('手动刷新绕过缓存重新离线读取，模型输入模态变化后写回缓存并通知', async () => {
  const probeWith = (input: string[]) => {
    const probe = createRpc()
    probe.command.mockResolvedValueOnce({ success: true, data: { models: [{ ...model, input }] } })
      .mockResolvedValueOnce({ success: true, data: {} })
    return probe.rpc
  }
  const createProbe = vi.fn().mockReturnValueOnce(probeWith(['text'])).mockReturnValueOnce(probeWith(['text', 'image']))
  const notify = vi.fn()
  const catalog = new PiModelCatalog(undefined, () => {}, notify, createProbe)

  await expect(catalog.list(pi)).resolves.toMatchObject({ data: [{ inputModalities: ['text'] }] })
  await expect(catalog.list(pi)).resolves.toMatchObject({ data: [{ inputModalities: ['text'] }] })
  expect(createProbe).toHaveBeenCalledTimes(1)

  const refreshed = await catalog.refresh(pi)
  expect(refreshed).toMatchObject({ data: [{ inputModalities: ['text', 'image'] }] })
  expect(await catalog.list(pi)).toEqual(refreshed)
  expect(notify).toHaveBeenCalledTimes(1)
})
