import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { PROJECT_BRIDGE } from '@qn/protocol'
import { planAgentLaunch } from './agentLaunch'
import { callTerminalDelegationTool, createTerminalDelegationTools, TERMINAL_DELEGATION_ENV, terminalDelegationReleaseCommand } from './delegationTools'

it('原生工具只使用启动时绑定的终端身份和已校验操作', async () => {
  const scope = { stateDir: '/state', terminal: 'active-terminal' }
  const request = vi.fn(async () => ({ ok: true, data: { id: 'task' } }))
  const close = vi.fn()
  const connect = vi.fn(async () => ({ request, close }))
  const reply = await callTerminalDelegationTool(scope, 'qingcode_start', {
    terminal: 'other-terminal', thread: 'a-thread', route: 'a-route', operation: 'stop',
    target: 'worker', agent: 'claude', cwd: '/repo', prompt: 'Review', worktree: { base: 'origin/test' },
  }, connect)
  expect(connect).toHaveBeenCalledWith(scope.stateDir)
  expect(request).toHaveBeenCalledExactlyOnceWith(PROJECT_BRIDGE.call, {
    kind: 'delegation', terminal: scope.terminal,
    action: { operation: 'start', target: 'worker', agent: 'claude', cwd: '/repo', prompt: 'Review', worktree: { base: 'origin/test' } },
  }, expect.any(Number))
  expect(reply).toEqual({ content: [{ type: 'text', text: '{"id":"task"}' }] })
  expect(close).toHaveBeenCalledOnce()
  expect(await callTerminalDelegationTool(scope, 'qingcode_start', { cwd: '../repo' }, connect)).toMatchObject({ isError: true })
  expect(connect).toHaveBeenCalledOnce()
})

it('等待遇到需要用户或主控处理的状态时立即返回', async () => {
  const waiting = { id: 'task', agent: 'codex', cwd: '/repo', status: 'waiting', turns: 1, createdAt: 0, updatedAt: 1 }
  const request = vi.fn(async () => ({ ok: true, data: waiting }))
  const close = vi.fn()
  const scope = { stateDir: '/state', terminal: 'active-terminal' }
  const reply = await callTerminalDelegationTool(scope, 'qingcode_wait', { id: 'task' }, async () => ({ request, close }))
  expect(request).toHaveBeenCalledTimes(1)
  expect(reply).toEqual({ content: [{ type: 'text', text: JSON.stringify(waiting) }] })
})

it('终端通过操作 ID 查回执，带交付要求的派发使用新协议操作', async () => {
  const scope = { stateDir: '/state', terminal: 'active-terminal' }
  const request = vi.fn(async () => ({ ok: true, data: { id: 'task' } }))
  const connect = async () => ({ request, close: vi.fn() })
  const args = { target: 'worker', agent: 'claude', cwd: '/repo', prompt: 'Edit', worktree: {}, expectPatch: true, operationId: 'edit-1' }
  await callTerminalDelegationTool(scope, 'qingcode_start', args, connect)
  await callTerminalDelegationTool(scope, 'qingcode_receipt', { operationId: args.operationId }, connect)
  expect(request).toHaveBeenNthCalledWith(1, PROJECT_BRIDGE.call, { kind: 'delegation', terminal: scope.terminal, action: { ...args, operation: 'startTracked' } }, expect.any(Number))
  expect(request).toHaveBeenNthCalledWith(2, PROJECT_BRIDGE.call, { kind: 'delegation', terminal: scope.terminal, action: { operation: 'receipt', operationId: args.operationId } }, expect.any(Number))
})

it('三种 Agent 的启动配置不会把终端身份暴露到参数或共享文件', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'qn delegation '))
  const handle = 'private-terminal-handle'
  try {
    const [codex, legacyCodex, claude, pi] = await Promise.all([
      createTerminalDelegationTools(stateDir, 'codex', handle, '0.172.0'),
      createTerminalDelegationTools(stateDir, 'codex', handle, '0.171.0'),
      createTerminalDelegationTools(stateDir, 'claude', handle),
      createTerminalDelegationTools(stateDir, 'pi', handle),
    ])
    expect(codex.args).toContain('--no-daemon')
    expect(codex.args).toContain("mcp_servers.qingcode_delegation.env_vars=['QINGCODE_TERMINAL_DELEGATION']")
    expect(planAgentLaunch({ kind: 'codex', from: 'thread-id' }, {
      platform: 'win32', env: {}, resolveExecutable: () => "C:\\Program Files\\Codex\\codex.exe",
      defaultShell: 'unused', newSessionId: () => 'unused',
    }, codex, '0.172.0').args[3]).toContain("'resume' 'thread-id'")
    expect(legacyCodex.args).toEqual([])
    expect(claude.args[0]).toBe('--mcp-config')
    const config = await readFile(claude.args[1]!, 'utf8')
    expect(config).toContain(TERMINAL_DELEGATION_ENV)
    expect(config).not.toContain(handle)
    expect(pi.args[0]).toBe('--extension')
    const extension = await readFile(pi.args[1]!, 'utf8')
    expect(extension).toContain('pi.registerTool')
    expect(extension).not.toContain(handle)
    for (const launch of [codex, legacyCodex, claude, pi]) {
      expect(launch.env[TERMINAL_DELEGATION_ENV]).toBe(handle)
      expect(launch.args.join(' ')).not.toContain(handle)
    }
    expect(terminalDelegationReleaseCommand(stateDir).argv).toEqual([process.execPath, process.argv[1], 'agents-release', '--state-dir', stateDir])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})
