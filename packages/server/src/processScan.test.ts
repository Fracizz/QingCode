import { describe, expect, it, vi } from 'vitest'
import { createPersistentScanner, createProcessSampler, scanProcesses, type ProcessSamplerDeps } from './processScan'
import type { ProcessRoots, ProcSample } from './processTree'

const roots: ProcessRoots = { daemonPid: 10, terminals: [], spare: [], agents: [] }

function makeDeps(frames: ProcSample[][], clock = { now: 0 }): ProcessSamplerDeps & { clock: { now: number } } {
  let index = 0
  let busy = 0
  return {
    clock,
    scan: vi.fn(async () => ({ samples: frames[Math.min(index++, frames.length - 1)]! })),
    now: () => clock.now,
    cpuSample: () => { busy += 500; return { threads: 2, idle: 500 + busy, busy } },
    availableMemory: async () => 4_000,
    totalMemory: () => 10_000,
    cores: () => 2,
    platform: 'linux',
  }
}

describe('createProcessSampler', () => {
  it('首次 cpu 为 null，第二次按时间差计算；memory 为 rss', async () => {
    const deps = makeDeps([
      [{ pid: 10, ppid: 1, cpuMs: 1_000, memory: 100 }],
      [{ pid: 10, ppid: 1, cpuMs: 2_000, memory: 120 }],
    ])
    const sampler = createProcessSampler(deps)
    const first = await sampler.read(() => roots)
    expect(first.cpuUsage).toBeNull()
    expect(first.server).toEqual({ cpu: null, memory: 100, processes: 1 })
    expect(first.memoryMetric).toBe('rss')
    expect(first.memoryUsed).toBe(6_000)

    deps.clock.now = 5_000
    const second = await sampler.read(() => roots)
    // 1000ms CPU / (5000ms × 2 核) = 10%
    expect(second.server.cpu).toBeCloseTo(10)
    expect(second.cpuUsage).not.toBeNull()
    expect(second.cpuThreads).toBe(2)
  })

  it('并发请求共用同一次扫描，1 秒内的重复请求复用结果', async () => {
    const deps = makeDeps([[{ pid: 10, ppid: 1, cpuMs: 0, memory: 1 }]])
    const sampler = createProcessSampler(deps)
    await Promise.all([sampler.read(() => roots), sampler.read(() => roots)])
    deps.clock.now = 500
    await sampler.read(() => roots)
    expect(deps.scan).toHaveBeenCalledTimes(1)
    deps.clock.now = 2_000
    await sampler.read(() => roots)
    expect(deps.scan).toHaveBeenCalledTimes(2)
  })

  it('上一次快照太旧时不作为 CPU 基线；扫描失败退化为空结果并回调', async () => {
    const deps = makeDeps([[{ pid: 10, ppid: 1, cpuMs: 1, memory: 1 }]])
    const sampler = createProcessSampler(deps)
    await sampler.read(() => roots)
    deps.clock.now = 10 * 60 * 1000
    expect((await sampler.read(() => roots)).server.cpu).toBeNull()

    const onError = vi.fn()
    const failing = createProcessSampler({ ...deps, scan: async (): Promise<never> => { throw new Error('boom') }, onError })
    const result = await failing.read(() => roots)
    expect(result.server).toEqual({ cpu: null, memory: null, processes: 0 })
    expect(onError).toHaveBeenCalled()
  })

  it('带回扫描得到的 CPU 频率，读不到时为 null', async () => {
    const deps = makeDeps([[]])
    expect((await createProcessSampler(deps).read(() => roots)).cpuFrequencyMhz).toBeNull()
    const result = await createProcessSampler({ ...deps, scan: async () => ({ samples: [], cpuMhz: 3_400 }) }).read(() => roots)
    expect(result.cpuFrequencyMhz).toBe(3_400)
  })

  it('Windows 报告工作集', async () => {
    const result = await createProcessSampler({ ...makeDeps([[]]), platform: 'win32' }).read(() => roots)
    expect(result.memoryMetric).toBe('working-set')
  })
})

describe('scanProcesses（本机真实扫描）', () => {
  it('能读到当前进程及其内存', async () => {
    const { samples, cpuMhz } = await scanProcesses()
    // 部分环境读不到频率，读到时必须是合理的 MHz 数值。
    if (cpuMhz) {
      expect(cpuMhz).toBeGreaterThan(100)
      expect(cpuMhz).toBeLessThan(10_000)
    }
    const self = samples.find((sample) => sample.pid === process.pid)
    expect(self).toBeDefined()
    expect(self!.memory).toBeGreaterThan(0)
    expect(self!.ppid).toBeGreaterThan(0)
  }, 15_000)
})

describe('createPersistentScanner', () => {
  // 用 node 模拟 PowerShell 循环：每读到一行就输出一个序号并以 QN_END 收尾。
  const echo = `process.stdout.write('QN_READY\\n'); let n = 0; process.stdin.on('data', (d) => { for (const _ of String(d).split('\\n').slice(0, -1)) { n += 1; process.stdout.write('run' + n + '\\nQN_END\\n') } })`
  const hang = "process.stdin.on('data', () => {})"

  it('复用同一个子进程，空闲退出后重新拉起', async () => {
    const scanner = createPersistentScanner({ command: process.execPath, args: ['-e', echo], idleMs: 200, ready: true })
    try {
      expect((await scanner.scan()).text.trim()).toBe('run1')
      expect((await scanner.scan()).text.trim()).toBe('run2')
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect((await scanner.scan()).text.trim()).toBe('run1')
    } finally {
      scanner.close()
    }
  }, 15_000)

  it('超时后丢弃子进程，下一次重新拉起', async () => {
    const scanner = createPersistentScanner({ command: process.execPath, args: ['-e', hang], timeoutMs: 200, coldTimeoutMs: 300 })
    try {
      await expect(scanner.scan()).rejects.toThrow('process_scan_timeout')
      await expect(scanner.scan()).rejects.toThrow('process_scan_timeout')
    } finally {
      scanner.close()
    }
  })

  it('命令不存在时报错而不是挂起', async () => {
    const scanner = createPersistentScanner({ command: 'qn-no-such-command', args: [], coldTimeoutMs: 2_000 })
    await expect(scanner.scan()).rejects.toThrow()
    scanner.close()
  })
})
