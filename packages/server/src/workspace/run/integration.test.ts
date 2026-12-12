import { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RunDataEvt, RunExitEvt } from './types'
import type { WorkspaceContext } from '../registry'
import { RunManager } from './manager'

// 真实子进程的集成测试：每个用例都有超时，不启动任何长期运行的服务。

const isWindows = process.platform === 'win32'

type Events = { data: RunDataEvt[]; exits: RunExitEvt[] }

function fakeContext(events: Events): { ctx: WorkspaceContext; close: () => void } {
  const cleanups: Array<() => void> = []
  const ctx: WorkspaceContext = {
    clientId: 1,
    emit(name, payload) {
      if (name === 'run.data') events.data.push(payload as RunDataEvt)
      if (name === 'run.exit') events.exits.push(payload as RunExitEvt)
    },
    onClose(cleanup) {
      cleanups.push(cleanup)
    },
    log() {},
  }
  return { ctx, close: () => cleanups.forEach((fn) => fn()) }
}

async function waitExit(events: Events, runId: string, timeoutMs = 10_000): Promise<RunExitEvt> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const exit = events.exits.find((item) => item.runId === runId)
    if (exit) return exit
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`run ${runId} 未在 ${timeoutMs}ms 内结束`)
}

function textOf(events: Events, runId: string, stream?: 'stdout' | 'stderr'): string {
  return events.data
    .filter((item) => item.runId === runId && (!stream || item.stream === stream))
    .map((item) => item.data)
    .join('')
}

let dir = ''
let manager: RunManager
const events: Events = { data: [], exits: [] }

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-run-'))
  manager = new RunManager()
  manager.subscribe(fakeContext(events).ctx)
})

afterAll(async () => {
  await manager.shutdown()
  // Windows 上 taskkill 返回后，子进程的工作目录句柄可能稍后才释放。
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
})

it('工作目录检查期间计入正在启动，关停时不会再派生进程', async () => {
  const spawnProcess = vi.fn(() => { throw new Error('关停后不应派生进程') })
  const closing = new RunManager({ spawn: spawnProcess })
  const starting = closing.start({ cwd: dir, task: { type: 'command', target: 'echo x' } })
  expect(closing.activeCount()).toBe(1)
  await closing.shutdown()
  await expect(starting).rejects.toThrow('daemon 正在退出')
  expect(closing.activeCount()).toBe(0)
  expect(spawnProcess).not.toHaveBeenCalled()
})

it.each(['exit', 'silent'] as const)('Windows 启动时立即停止，等待有上限且跳过已退出的进程（%s）', async (mode) => {
  const child = new ChildProcess()
  Object.defineProperty(child, 'pid', { value: 42 })
  const spawnProcess = vi.fn((file: string) => {
    if (file === 'taskkill') {
      const killer = new ChildProcess()
      queueMicrotask(() => killer.emit('exit', 0))
      return killer
    }
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  const runner = new RunManager({ platform: 'win32', spawn: spawnProcess })
  vi.useFakeTimers()
  try {
    const { runId } = await runner.start({ cwd: dir, task: { type: 'command', target: 'echo x' } })
    const stopping = runner.stop(runId)
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    if (mode === 'exit') {
      Object.defineProperty(child, 'exitCode', { value: 0 })
      child.emit('exit', 0, null)
    }
    await vi.advanceTimersByTimeAsync(500)
    await stopping
    expect(spawnProcess).toHaveBeenCalledTimes(mode === 'exit' ? 1 : 2)
    child.emit('close', 0, null)
  } finally {
    vi.useRealTimers()
  }
})

it('Windows 关停会清理尚未发出 spawn 事件的进程，taskkill 有等待上限', async () => {
  const child = new ChildProcess()
  const killer = new ChildProcess()
  Object.defineProperty(child, 'pid', { value: 42 })
  const childKill = vi.spyOn(child, 'kill').mockReturnValue(true)
  const killerKill = vi.spyOn(killer, 'kill').mockReturnValue(true)
  let spawned!: () => void
  const spawning = new Promise<void>((resolve) => { spawned = resolve })
  const spawnProcess = vi.fn((file: string) => {
    if (file === 'taskkill') return killer
    spawned()
    return child
  })
  const closing = new RunManager({ platform: 'win32', spawn: spawnProcess })
  const starting = closing.start({ cwd: dir, task: { type: 'command', target: 'echo x' } })
  await spawning
  expect(closing.activeCount()).toBe(1)

  vi.useFakeTimers()
  try {
    const shutdown = closing.shutdown()
    expect(closing.shutdown()).toBe(shutdown)
    child.emit('spawn')
    await expect(starting).rejects.toThrow('daemon 正在退出')
    expect(spawnProcess).toHaveBeenLastCalledWith('taskkill', ['/T', '/F', '/PID', '42'], {
      stdio: 'ignore', windowsHide: true,
    })
    expect(childKill).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    await shutdown
    expect(killerKill).toHaveBeenCalledOnce()
    expect(childKill).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

describe.runIf(isWindows)('RunManager（Windows）', () => {
  it('command 经 cmd 执行，区分 stdout/stderr，注入 FORCE_COLOR 与 task.env', async () => {
    const { runId, pid } = await manager.start({
      cwd: dir,
      task: { type: 'command', target: 'echo hello %FORCE_COLOR% %MODE% && echo oops 1>&2', env: { MODE: "it's" } },
      label: 'echo',
      key: 'c/t',
    })
    expect(pid).toBeGreaterThan(0)
    const exit = await waitExit(events, runId)
    expect(exit.exitCode).toBe(0)
    expect(textOf(events, runId, 'stdout')).toContain("hello 1 it's")
    expect(textOf(events, runId, 'stderr')).toContain('oops')
    const info = manager.list().find((item) => item.runId === runId)
    expect(info).toMatchObject({ label: 'echo', key: 'c/t', cwd: dir, exitCode: 0 })
    expect(info?.endedAt).toBeGreaterThan(0)
    const output = manager.output(runId, 0)
    expect(output.running).toBe(false)
    expect(output.chunks.map((c) => c.data).join('')).toContain('hello')
    expect(manager.output(runId, output.lastSeq).chunks).toEqual([])
  }, 20_000)

  it('bat 在子目录 cwd 下运行并返回退出码', async () => {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'sub', 'hi there.bat'), '@echo off\r\necho bat-ok %CD%\r\nexit /b 7\r\n')
    const { runId } = await manager.start({ cwd: dir, task: { type: 'bat', target: 'hi there.bat', cwd: 'sub' } })
    const exit = await waitExit(events, runId)
    expect(exit.exitCode).toBe(7)
    expect(textOf(events, runId)).toContain('bat-ok')
    expect(textOf(events, runId)).toContain('sub')
  }, 20_000)

  it('ps1 用 powershell -File 执行', async () => {
    fs.writeFileSync(path.join(dir, 'job.ps1'), 'Write-Output "ps1-ok $env:MODE"\r\nexit 3\r\n')
    const { runId } = await manager.start({ cwd: dir, task: { type: 'script', target: 'job.ps1', env: { MODE: 'm' } } })
    const exit = await waitExit(events, runId, 30_000)
    expect(textOf(events, runId)).toContain('ps1-ok m')
    expect(exit.exitCode).toBe(3)
  }, 40_000)

  it('run.stop 用 taskkill 结束进程树', async () => {
    const { runId } = await manager.start({ cwd: dir, task: { type: 'command', target: 'ping -n 60 127.0.0.1' } })
    expect(manager.activeCount()).toBeGreaterThan(0)
    await manager.stop(runId)
    const exit = await waitExit(events, runId)
    expect(exit.exitCode).not.toBe(0)
    // 已结束的再停一次是幂等的。
    await manager.stop(runId)
  }, 20_000)

  it('工作目录不存在时报 not_found', async () => {
    await expect(
      manager.start({ cwd: dir, task: { type: 'command', target: 'echo x', cwd: 'missing' } }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe.runIf(!isWindows)('RunManager（POSIX）', () => {
  it('command 走 sh -lc，stop 杀进程组', async () => {
    const { runId } = await manager.start({ cwd: dir, task: { type: 'command', target: 'echo hi $FORCE_COLOR' } })
    expect((await waitExit(events, runId)).exitCode).toBe(0)
    expect(textOf(events, runId)).toContain('hi 1')
    const long = await manager.start({ cwd: dir, task: { type: 'command', target: 'sleep 60' } })
    await manager.stop(long.runId)
    const exit = await waitExit(events, long.runId)
    expect(exit.signal ?? exit.exitCode).toBeTruthy()
  }, 20_000)
})
