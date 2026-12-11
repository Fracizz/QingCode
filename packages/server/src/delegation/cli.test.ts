import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PROJECT_BRIDGE } from '@qn/protocol'
import { parseDelegationCli, runDelegationCli } from './cli'

const prefix = ['--state-dir', '/tmp', '--route', 'route', '--thread', 'main-thread']
const running = { id: 'task', agent: 'pi', cwd: '/repo', status: 'waiting', turns: 1, createdAt: 0, updatedAt: 1 }
const setup = () => {
  const io = { stdout: vi.fn(), stderr: vi.fn() }
  const client = { request: vi.fn(async (): Promise<unknown> => ({ ok: true, data: running })), close: vi.fn() }
  return { io, client, connect: vi.fn(async () => client) }
}
afterEach(() => vi.useRealTimers())

it('解析子命令、提示词互斥以及 wait 超时边界', () => {
  expect(parseDelegationCli([...prefix, 'start', '--target', 'worker', '--agent', 'claude',
    '--cwd', '/repo', '--prompt', 'hello', '--json'])).toMatchObject({
    thread: 'main-thread', json: true, action: { operation: 'start', agent: 'claude', prompt: 'hello' },
  })
  expect(parseDelegationCli([...prefix, 'wait', 'id'])).toMatchObject({ timeout: 300 })
  expect(parseDelegationCli([...prefix, 'wait', 'id', '--timeout', '1800'])).toMatchObject({ timeout: 1800 })
  expect(() => parseDelegationCli([...prefix, 'wait', 'id', '--timeout', '1801'])).toThrow(/1800/)
  expect(() => parseDelegationCli([...prefix, 'send', 'id', '--prompt', 'a', '--prompt-file', 'b'])).toThrow(/exactly one/)
  expect(() => parseDelegationCli([...prefix, 'targets', '--access', 'fullAccess'])).toThrow()
  expect(() => parseDelegationCli([...prefix, 'read'])).toThrow()
})

it('读取 UTF-8 提示词文件并带原始会话 id 发起 IPC 请求', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-agents-cli-'))
  try {
    const file = join(dir, 'task.txt')
    await writeFile(file, '请检查结果\n')
    const { io, client, connect } = setup()
    expect(await runDelegationCli([...prefix, 'send', 'task', '--prompt-file', file], io, connect)).toBe(0)
    expect(client.request).toHaveBeenCalledWith(PROJECT_BRIDGE.call, {
      kind: 'delegation', route: 'route', thread: 'main-thread', action: { operation: 'send', id: 'task', prompt: '请检查结果\n' },
    }, expect.any(Number))
    expect(client.close).toHaveBeenCalledOnce()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('在 3 秒间隔查询并在时限处退出 3', async () => {
  vi.useFakeTimers()
  const { io, client, connect } = setup()
  const delay = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms) })
  expect(await runDelegationCli([...prefix, 'wait', 'task', '--timeout', '7', '--json'], io, connect, delay)).toBe(3)
  expect(delay.mock.calls).toEqual([[3000], [3000], [1000]])
  expect(client.request).toHaveBeenCalledTimes(3)
  expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({ ok: false, error: { code: 'timeout', message: expect.stringContaining('wait again') } })
})

it('任一终态退出 0，skill 的 JSON 不需要路由', async () => {
  const { io, client, connect } = setup()
  client.request.mockResolvedValueOnce({ ok: true, data: { ...running, status: 'failed', error: 'agent_exited' } })
  expect(await runDelegationCli([...prefix, 'wait', 'task'], io, connect)).toBe(0)
  expect(await runDelegationCli(['skill', '--json'], io, connect)).toBe(0)
  expect(connect).toHaveBeenCalledOnce()
  expect(JSON.parse(io.stdout.mock.calls[1]![0])).toMatchObject({ ok: true, data: expect.stringContaining('Users handle approvals') })
})
