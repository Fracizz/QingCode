import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PROJECT_BRIDGE } from '@qn/protocol'
import { TERMINAL_DELEGATION_ENV } from '../terminal/delegationTools'
import { parseDelegationCli, runDelegationCli } from './cli'

const prefix = ['--state-dir', '/tmp', '--route', 'route', '--thread', 'main-thread']
const running = { id: 'task', agent: 'pi', cwd: '/repo', status: 'waiting', turns: 1, createdAt: 0, updatedAt: 1 }
const setup = () => {
  const io = { stdout: vi.fn(), stderr: vi.fn() }
  const client = { request: vi.fn(async (): Promise<unknown> => ({ ok: true, data: running })), close: vi.fn() }
  return { io, client, connect: vi.fn(async () => client) }
}
afterEach(() => vi.useRealTimers())

it('终端备用命令只从当前进程环境取身份', async () => {
  const args = ['--state-dir', '/tmp', '--current-terminal', 'targets']
  expect(() => parseDelegationCli(args, '')).toThrow(/no QingCode terminal binding/)
  expect(() => parseDelegationCli([...args, '--route', 'another-route'], 'terminal')).toThrow()
  expect(() => parseDelegationCli(['--state-dir', '/tmp', '--terminal', 'spoofed', 'targets'])).toThrow()
  vi.stubEnv(TERMINAL_DELEGATION_ENV, 'current-terminal')
  try {
    const { io, client, connect } = setup()
    expect(await runDelegationCli(args, io, connect)).toBe(0)
    expect(client.request).toHaveBeenCalledExactlyOnceWith(PROJECT_BRIDGE.call, {
      kind: 'delegation', terminal: 'current-terminal', action: { operation: 'targets' },
    }, expect.any(Number))
  } finally {
    vi.unstubAllEnvs()
  }
})

it('解析子命令、提示词互斥以及 wait 超时边界', () => {
  expect(parseDelegationCli([...prefix, 'start', '--target', 'worker', '--agent', 'claude',
    '--cwd', '/repo', '--prompt', 'hello', '--json'])).toMatchObject({
    thread: 'main-thread', json: true, action: { operation: 'start', agent: 'claude', prompt: 'hello' },
  })
  expect(parseDelegationCli([...prefix, 'start', '--target', 'worker', '--agent', 'codex', '--cwd', '/repo',
    '--title', '导出接口', '--prompt', 'hello'])).toMatchObject({ action: { operation: 'start', title: '导出接口' } })
  expect(parseDelegationCli([...prefix, 'start', '--target', 'worker', '--agent', 'codex', '--cwd', '/repo',
    '--model', 'gpt-5.2', '--effort', 'high', '--service-tier', 'fast', '--prompt', 'hello'])).toMatchObject({ action: { model: 'gpt-5.2', effort: 'high', serviceTier: 'fast' } })
  expect(() => parseDelegationCli([...prefix, 'send', 'id', '--model', 'x', '--prompt', 'a'])).toThrow()
  expect(() => parseDelegationCli([...prefix, 'send', 'id', '--title', 'x', '--prompt', 'a'])).toThrow()
  expect(parseDelegationCli([...prefix, 'wait', 'id'])).toMatchObject({ timeout: 300 })
  expect(parseDelegationCli([...prefix, 'wait', 'id', '--timeout', '1800'])).toMatchObject({ timeout: 1800 })
  expect(() => parseDelegationCli([...prefix, 'wait', 'id', '--timeout', '1801'])).toThrow(/1800/)
  expect(() => parseDelegationCli([...prefix, 'send', 'id', '--prompt', 'a', '--prompt-file', 'b'])).toThrow(/exactly one/)
  expect(() => parseDelegationCli([...prefix, 'targets', '--access', 'fullAccess'])).toThrow()
  expect(() => parseDelegationCli([...prefix, 'read'])).toThrow()
  const start = [...prefix, 'start', '--target', 'local', '--agent', 'codex', '--cwd', '/repo', '--prompt', 'hello']
  expect(parseDelegationCli([...start, '--wait', '--timeout', '9', '--worktree', 'new', '--base', 'origin/test']))
    .toMatchObject({ wait: true, timeout: 9, action: { worktree: { base: 'origin/test' } } })
  for (const flags of [['--worktree', 'reuse'], ['--base', 'HEAD'], ['--worktree', 'new', '--base', '-bad'],
    ['--timeout', '9'], ['--wait', '--wait']]) expect(() => parseDelegationCli([...start, ...flags])).toThrow()
  expect(() => parseDelegationCli([...prefix, 'cleanup', 'task'])).toThrow()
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

it('带操作 ID 的任务用回执继续等待，输出交付状态且延续退出码约定', async () => {
  const { io, client, connect } = setup()
  const operationId = 'implementation-1'
  const receipt = { operationId, delivery: 'confirmed' }
  const completion = { verification: 'not_run', patch: { status: 'missing' } }
  client.request.mockResolvedValueOnce({ ok: true, data: { ...running, receipt } })
    .mockResolvedValueOnce({ ok: true, data: { ...running, status: 'completed', receipt, completion } })
  const start = [...prefix, 'start', '--target', 'worker', '--agent', 'pi', '--cwd', '/repo', '--prompt', 'edit']
  expect(() => parseDelegationCli([...start, '--expect-patch'])).toThrow()
  expect(await runDelegationCli([...start, '--operation-id', operationId, '--worktree', 'new', '--expect-patch', '--wait', '--json'], io, connect)).toBe(0)
  expect(client.request.mock.calls).toEqual([
    [PROJECT_BRIDGE.call, expect.objectContaining({ action: expect.objectContaining({ operation: 'startTracked', operationId, worktree: {}, expectPatch: true }) }), expect.any(Number)],
    [PROJECT_BRIDGE.call, expect.objectContaining({ action: { operation: 'receipt', operationId } }), expect.any(Number)],
  ])
  expect(JSON.parse(io.stdout.mock.lastCall![0])).toMatchObject({ data: { status: 'completed', receipt, completion } })
  expect(parseDelegationCli([...prefix, 'receipt', operationId]).action).toMatchObject({ operation: 'receipt', operationId })
})

it('start --wait 使用同一连接等待返回的任务 id，仅输出终态', async () => {
  const { io, client, connect } = setup()
  const start = [...prefix, 'start', '--target', 'local', '--agent', 'pi', '--cwd', '/repo', '--prompt', 'hello', '--wait', '--json']
  client.request.mockResolvedValueOnce({ ok: true, data: running })
    .mockResolvedValueOnce({ ok: true, data: running })
    .mockResolvedValueOnce({ ok: true, data: { ...running, status: 'completed', result: 'done' } })
  const delay = vi.fn(async () => {})
  expect(await runDelegationCli(start, io, connect, delay)).toBe(0)
  expect(connect).toHaveBeenCalledOnce()
  expect(client.request).toHaveBeenNthCalledWith(1, PROJECT_BRIDGE.call,
    expect.objectContaining({ action: { operation: 'start', target: 'local', agent: 'pi', cwd: '/repo', prompt: 'hello' } }), expect.any(Number))
  expect(client.request).toHaveBeenNthCalledWith(2, PROJECT_BRIDGE.call,
    expect.objectContaining({ action: { operation: 'read', id: 'task' } }), expect.any(Number))
  expect(delay).toHaveBeenCalledExactlyOnceWith(3000)
  expect(io.stdout).toHaveBeenCalledOnce()
  expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({ ok: true, data: { status: 'completed', result: 'done' } })

  vi.useFakeTimers()
  io.stdout.mockClear()
  const advance = async (ms: number) => { vi.setSystemTime(Date.now() + ms) }
  expect(await runDelegationCli([...start, '--timeout', '2'], io, connect, advance)).toBe(3)
  expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({ data: { id: 'task' }, error: { code: 'timeout' } })
})

it('原样输出或保存补丁，超限时保留已有文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-agents-diff-'))
  try {
    const out = join(dir, 'changes.patch')
    const patch = 'diff --git a/file b/file\n+内容\n'
    const data = { patch, base: 'base', head: 'head', files: 1 }
    const args = [...prefix, 'diff', 'task']
    const { io, client, connect } = setup()
    client.request.mockResolvedValue({ ok: true, data })
    expect(await runDelegationCli(args, io, connect)).toBe(0)
    expect(io.stdout).toHaveBeenCalledExactlyOnceWith(patch)
    expect(await runDelegationCli([...args, '--out', out, '--json'], io, connect)).toBe(0)
    expect(await readFile(out, 'utf8')).toBe(patch)
    expect(JSON.parse(io.stdout.mock.calls[1]![0])).toEqual({ ok: true, data })
    client.request.mockResolvedValue({ ok: true, data: { ...data, patch: '', truncated: true } })
    expect(await runDelegationCli([...args, '--out', out], io, connect)).toBe(1)
    expect(await readFile(out, 'utf8')).toBe(patch)
    expect(io.stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('transfer limit'))
    // 无改动时不写空补丁文件，提示没有改动。
    const empty = join(dir, 'empty.patch')
    io.stdout.mockClear()
    client.request.mockResolvedValue({ ok: true, data: { ...data, patch: '', files: 0 } })
    expect(await runDelegationCli([...args, '--out', empty], io, connect)).toBe(0)
    await expect(readFile(empty, 'utf8')).rejects.toThrow()
    expect(io.stdout).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('No changes relative to base base'))
    // 含非 UTF-8 文本的补丁按 base64 传输，写文件时还原原始字节。
    const raw = Buffer.concat([Buffer.from('diff --git a/x b/x\n+'), Buffer.from([0xd6, 0xd0]), Buffer.from('\n')])
    const encoded = join(dir, 'gbk.patch')
    client.request.mockResolvedValue({ ok: true, data: { ...data, patch: raw.toString('base64'), encoding: 'base64' } })
    expect(await runDelegationCli([...args, '--out', encoded], io, connect)).toBe(0)
    expect(await readFile(encoded)).toEqual(raw)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('approve 需要请求 id 与决定；waiting 且带待审批项时 wait 退出 4，让主控先决定', async () => {
  expect(parseDelegationCli([...prefix, 'approve', 'task', '--request', 'r1', '--decision', 'decline']))
    .toMatchObject({ action: { operation: 'approve', id: 'task', requestId: 'r1', decision: 'decline' } })
  for (const args of [['approve', 'task'], ['approve', 'task', '--request', 'r1'], ['approve', 'task', '--request', 'r1', '--decision', 'always'],
    ['approve', 'task', '--request', 'r1', '--decision', 'accept', '--session', 'x'], ['read', 'task', '--request', 'r1']]) {
    expect(() => parseDelegationCli([...prefix, ...args])).toThrow()
  }
  const { io, client, connect } = setup()
  expect(await runDelegationCli([...prefix, 'approve', 'task', '--request', 'r1', '--decision', 'accept'], io, connect)).toBe(0)
  expect(client.request).toHaveBeenCalledWith(PROJECT_BRIDGE.call, expect.objectContaining({
    action: { operation: 'approve', id: 'task', requestId: 'r1', decision: 'accept' },
  }), expect.any(Number))
  // 没有待审批项（开关未开或用户处理中）时按原样继续等待。
  const pending = { ...running, pendingApproval: { requestId: 'r1', kind: 'command', summary: '$ make' } }
  const approval = setup()
  approval.client.request.mockResolvedValue({ ok: true, data: pending })
  const delay = vi.fn(async () => undefined)
  expect(await runDelegationCli([...prefix, 'wait', 'task', '--json'], approval.io, approval.connect, delay)).toBe(4)
  expect(delay).not.toHaveBeenCalled()
  expect(JSON.parse(approval.io.stdout.mock.calls[0]![0])).toMatchObject({ ok: true, data: { pendingApproval: { requestId: 'r1' } } })
  expect(approval.io.stderr).toHaveBeenCalledWith(expect.stringContaining('approve'))
  // start --wait 刚派发就处于待审批时同样退出 4。
  const started = setup()
  started.client.request.mockResolvedValue({ ok: true, data: pending })
  expect(await runDelegationCli([...prefix, 'start', '--target', 'w', '--agent', 'codex', '--cwd', '/repo', '--prompt', 'x', '--wait'], started.io, started.connect)).toBe(4)
  const plain = setup()
  vi.useFakeTimers()
  const pause = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms) })
  expect(await runDelegationCli([...prefix, 'wait', 'task', '--timeout', '4'], plain.io, plain.connect, pause)).toBe(3)
})

const execOutput = (over: Record<string, unknown> = {}) => ({
  id: 'run-1', target: 'worker', cwd: '/repo', command: 'make test', running: true, chunks: [], lastSeq: 0, truncated: false, ...over,
})

it('exec 解析单行命令，--timeout 只用于前台等待', () => {
  const exec = [...prefix, 'exec', '--target', 'worker', '--cwd', '/repo', '--command']
  expect(parseDelegationCli([...exec, '--version'])).toMatchObject({ action: { operation: 'exec', target: 'worker', cwd: '/repo', command: '--version' }, timeout: 300 })
  expect(parseDelegationCli([...exec, 'make', '--timeout', '9'])).toMatchObject({ timeout: 9, detach: false })
  expect(parseDelegationCli([...exec, 'make', '--detach'])).toMatchObject({ detach: true })
  expect(() => parseDelegationCli([...exec, 'make', '--detach', '--timeout', '9'])).toThrow(/--timeout/)
  expect(() => parseDelegationCli([...exec, 'a\nb'])).toThrow(/single-line/)
  expect(() => parseDelegationCli([...prefix, 'exec', '--target', 'worker', '--cwd', 'relative', '--command', 'ls'])).toThrow()
  expect(parseDelegationCli([...prefix, 'output', 'run-1', '--wait', '--timeout', '5'])).toMatchObject({ wait: true, timeout: 5, action: { operation: 'output', id: 'run-1' } })
  expect(parseDelegationCli([...prefix, 'kill', 'run-1'])).toMatchObject({ action: { operation: 'kill', id: 'run-1' } })
  expect(() => parseDelegationCli([...prefix, 'output'])).toThrow()
})

it('exec 逐段打印输出并以远程退出码退出', async () => {
  const { io, client, connect } = setup()
  client.request
    .mockResolvedValueOnce({ ok: true, data: execOutput({ chunks: [{ seq: 1, stream: 'stdout', data: 'build\n' }], lastSeq: 1 }) })
    .mockResolvedValueOnce({ ok: true, data: execOutput({ running: false, exitCode: 2, chunks: [{ seq: 2, stream: 'stderr', data: 'failed\n' }], lastSeq: 2 }) })
  const delay = vi.fn(async () => undefined)
  expect(await runDelegationCli([...prefix, 'exec', '--target', 'worker', '--cwd', '/repo', '--command', 'make test'], io, connect, delay)).toBe(2)
  expect(io.stdout.mock.calls.map(([text]) => text)).toEqual(['build\n', 'failed\n'])
  expect(client.request).toHaveBeenLastCalledWith(PROJECT_BRIDGE.call, expect.objectContaining({
    action: { operation: 'output', id: 'run-1', since: 1 },
  }), expect.any(Number))
  expect(io.stderr).toHaveBeenCalledWith('Remote command exited with 2.')
})

it('exec 到时停止命令并退出 124；--detach 立即返回 id', async () => {
  vi.useFakeTimers()
  const { io, client, connect } = setup()
  client.request.mockResolvedValue({ ok: true, data: execOutput() })
  const delay = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms) })
  expect(await runDelegationCli([...prefix, 'exec', '--target', 'worker', '--cwd', '/repo', '--command', 'sleep 9', '--timeout', '2', '--json'], io, connect, delay)).toBe(124)
  expect(client.request).toHaveBeenLastCalledWith(PROJECT_BRIDGE.call, expect.objectContaining({ action: { operation: 'kill', id: 'run-1' } }), expect.any(Number))
  expect(JSON.parse(io.stdout.mock.calls.at(-1)![0])).toMatchObject({ ok: true, data: { id: 'run-1', timedOut: true } })
  client.request.mockClear()
  io.stdout.mockClear()
  expect(await runDelegationCli([...prefix, 'exec', '--target', 'worker', '--cwd', '/repo', '--command', 'sleep 9', '--detach'], io, connect, delay)).toBe(0)
  expect(client.request).toHaveBeenCalledOnce()
  expect(io.stdout).toHaveBeenLastCalledWith(expect.stringContaining('output run-1 --wait'))
})
