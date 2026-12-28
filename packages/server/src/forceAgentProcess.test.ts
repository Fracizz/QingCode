import { describe, expect, it, vi } from 'vitest'
import { AgentStillRunningError, forceAgentProcess, type ForceAgentDeps } from './forceAgentProcess'
import type { ProcSample } from './processTree'

const DAEMON = 10
const SHIM = 20
const NATIVE = 21
const TOOL = 22

/** 用假进程表模拟 POSIX 目标：只有列在 killable 中的进程会响应 SIGKILL。 */
function harness(options: { killable?: number[]; denied?: number[]; zombies?: number[] } = {}) {
  const killable = new Set(options.killable ?? [SHIM, NATIVE, TOOL])
  const sample = (pid: number, ppid: number): ProcSample => ({ pid, ppid, cpuMs: 0, memory: 0, startMs: pid * 10_000 })
  const table = new Map([sample(DAEMON, 1), sample(SHIM, DAEMON), sample(NATIVE, SHIM), sample(TOOL, NATIVE), sample(99, 1)]
    .map((entry) => [entry.pid, entry]))
  const killed: number[] = []
  let exited = (): void => {}
  const kill = (pid: number): void => {
    killed.push(pid)
    if (!killable.has(pid)) return
    if (options.zombies?.includes(pid)) table.set(pid, { ...table.get(pid)!, ppid: 1, zombie: true })
    else table.delete(pid)
    // 父进程退出后，子进程改由 1 号进程接管。
    for (const [child, entry] of table) if (entry.ppid === pid) table.set(child, { ...entry, ppid: 1 })
    if (pid === SHIM) exited()
  }
  const deps: ForceAgentDeps = {
    platform: 'linux', daemonPid: DAEMON, timeoutMs: 120,
    scan: vi.fn(async () => [...table.values()]),
    signal: (pid, signal) => {
      if (!table.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      if (options.denied?.includes(pid)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      if (signal === 'SIGKILL') kill(pid)
    },
  }
  const child = { pid: SHIM, kill: () => kill(SHIM) }
  const onExit = (listener: () => void) => { exited = listener; return () => { exited = () => {} } }
  return { table, killable, killed, deps, child, onExit }
}

describe('forceAgentProcess', () => {
  it('结束外壳和其中的 app-server、工具进程，不影响其他进程', async () => {
    const { table, killed, deps, child, onExit } = harness()
    await forceAgentProcess(child, onExit, 'Codex', [], deps)
    expect(killed.sort()).toEqual([SHIM, NATIVE, TOOL])
    expect([...table.keys()]).toEqual([DAEMON, 99])
  })

  it('外壳已退出但 app-server 仍存活时报错并给出 PID，重试继续结束它', async () => {
    const { killable, table, deps, child, onExit } = harness({ killable: [SHIM, TOOL] })
    const error = await forceAgentProcess(child, onExit, 'Codex', [], deps).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(AgentStillRunningError)
    expect(error).toMatchObject({ code: 'agent_still_running', message: expect.stringContaining(`PID ${NATIVE}`) })
    killable.add(NATIVE)
    await forceAgentProcess(null, onExit, 'Codex', (error as AgentStillRunningError).remaining, deps)
    expect(table.has(NATIVE)).toBe(false)
  })

  it('僵尸进程和无权结束的进程不阻止重启', async () => {
    const { deps, child, onExit } = harness({ zombies: [NATIVE], denied: [TOOL] })
    await expect(forceAgentProcess(child, onExit, 'Codex', [], deps)).resolves.toBeUndefined()
  })

  it('PID 已被其他进程复用时不结束它的子进程', async () => {
    const { table, killed, deps, child, onExit } = harness()
    table.set(SHIM, { ...table.get(SHIM)!, ppid: 1 })
    await forceAgentProcess(child, onExit, 'Codex', [], deps)
    expect(killed).toEqual([SHIM])
  })

  it('读不到进程列表时结束外壳，但不声称已全部退出', async () => {
    const { killed, deps, child, onExit } = harness()
    await expect(forceAgentProcess(child, onExit, 'Codex', [], { ...deps, scan: async () => { throw new Error('denied') } }))
      .rejects.toThrow('无法确认 Codex 的旧进程已退出')
    expect(killed).toEqual([SHIM])
  })
})
