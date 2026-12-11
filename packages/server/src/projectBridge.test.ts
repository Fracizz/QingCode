import { expect, it, vi } from 'vitest'
import { PROJECT_BRIDGE } from '@qn/protocol'
import { ProjectBridge, type TerminalDelegationOrigin } from './projectBridge'

it('终端只通过登记它的桌面路由派发，桌面重连后仍使用同一个进程身份', async () => {
  const bridge = new ProjectBridge()
  let active = true
  const origin: TerminalDelegationOrigin = {
    owner: 'a'.repeat(64), termId: 'term-1', scope: 'scope-1', cwd: '/work/app', agent: 'claude',
    thread: 'main-thread', active: () => active,
  }
  const resolve = (handle: string) => handle === 'process-handle' ? origin : undefined
  const params = { kind: 'delegation', terminal: 'process-handle', action: { operation: 'list' } }
  const unrelated = vi.fn()
  bridge.openTerminal(1, unrelated, 'b'.repeat(64))
  await expect(bridge.call(10, params, resolve)).rejects.toThrow('派发工具不可用')
  const first = vi.fn()
  expect(bridge.openTerminal(2, first, origin.owner)).toEqual({ terminalDelegation: true })
  await expect(bridge.call(10, { ...params, thread: 'forged' }, resolve)).rejects.toThrow('终端派发工具已失效')
  const stale = bridge.call(10, params, resolve)
  expect(first).toHaveBeenCalledWith({ t: 'evt', name: PROJECT_BRIDGE.event, payload: {
    id: expect.any(String), kind: 'delegation', action: { operation: 'list' }, agent: 'claude', thread: 'main-thread',
    terminal: { id: 'term-1', scope: 'scope-1', cwd: '/work/app' },
  } })
  const staleResult = expect(stale).rejects.toThrow('电脑未返回')
  const second = vi.fn()
  bridge.openTerminal(3, second, origin.owner)
  await staleResult
  bridge.close(2)
  const call = bridge.call(11, params, resolve)
  const id = second.mock.calls[0]![0].payload.id
  bridge.reply(3, { id, ok: true, data: [] })
  await expect(call).resolves.toEqual({ id, ok: true, data: [] })
  expect(unrelated).not.toHaveBeenCalled()
  active = false
  await expect(bridge.call(11, params, resolve)).rejects.toThrow('终端派发工具已失效')
})
