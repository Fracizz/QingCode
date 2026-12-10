import { describe, expect, it } from 'vitest'
import { buildUsages, groupProcesses, usageOf, type ProcessRoots, type ProcSample, type ProcSnapshot } from './processTree'

const p = (pid: number, ppid: number, cpuMs: number, memory: number, startMs?: number): ProcSample =>
  ({ pid, ppid, cpuMs, memory, ...(startMs !== undefined ? { startMs } : {}) })

const snap = (atMs: number, samples: ProcSample[]): ProcSnapshot => ({ atMs, samples })

const roots = (over: Partial<ProcessRoots> = {}): ProcessRoots => ({
  daemonPid: 10, terminals: [], spare: [], agents: [], ...over,
})

describe('groupProcesses', () => {
  const samples = [
    p(1, 0, 0, 1), // 无关进程
    p(10, 1, 0, 1_000, 100), // daemon
    p(20, 10, 0, 100, 200), // 终端 shell
    p(21, 20, 0, 50, 210), // shell 子进程
    p(30, 10, 0, 300, 220), // codex
    p(31, 30, 0, 30, 230),
    p(40, 10, 0, 400, 240), // claude CLI（无 pid）
    p(41, 40, 0, 41, 250),
    p(50, 10, 0, 5, 260), // 预热终端
    p(60, 10, 0, 6, 270), // 杂项
  ]

  it('终端优先，其次 Agent，剩余的 daemon 子树归服务自身', () => {
    const groups = groupProcesses(snap(0, samples), roots({
      terminals: [{ termId: 't1', pid: 20, cwd: '/w' }],
      agents: [{ agent: 'codex', pids: [30], unattributed: 0 }],
    }))
    expect(groups.terminals.get('t1')!.sort()).toEqual([20, 21])
    expect(groups.agents.get('codex')!.sort()).toEqual([30, 31])
    expect(groups.server.sort((a, b) => a - b)).toEqual([10, 40, 41, 50, 60])
  })

  it('同一进程只计一次：Agent 根落在终端子树里时归终端', () => {
    const groups = groupProcesses(snap(0, samples), roots({
      terminals: [{ termId: 't1', pid: 30, cwd: '/w' }],
      agents: [{ agent: 'codex', pids: [31], unattributed: 0 }],
    }))
    expect(groups.terminals.get('t1')!.sort()).toEqual([30, 31])
    expect(groups.agents.has('codex')).toBe(false)
  })

  it('Claude 按最早启动的未认领直接子进程推断，跳过预热终端', () => {
    const groups = groupProcesses(snap(0, samples), roots({
      terminals: [{ termId: 't1', pid: 20, cwd: '/w' }],
      agents: [{ agent: 'codex', pids: [30], unattributed: 0 }, { agent: 'claude', pids: [], unattributed: 1 }],
      spare: [40],
    }))
    // 40 是预热终端，跳过；剩下未认领的直接子进程里 50 启动最早。
    expect(groups.agents.get('claude')).toEqual([50])
    const plain = groupProcesses(snap(0, samples), roots({
      terminals: [{ termId: 't1', pid: 20, cwd: '/w' }],
      agents: [{ agent: 'codex', pids: [30], unattributed: 0 }, { agent: 'claude', pids: [], unattributed: 1 }],
    }))
    expect(plain.agents.get('claude')!.sort()).toEqual([40, 41])
  })

  it('子进程早于父进程创建视为 PID 复用，不归入', () => {
    const reused = [p(10, 1, 0, 1, 5_000), p(20, 10, 0, 1, 100), p(21, 10, 0, 1, 6_000)]
    const groups = groupProcesses(snap(0, reused), roots())
    expect(groups.server.sort()).toEqual([10, 21])
  })

  it('根进程不在快照里、pid 为 null 时没有成员', () => {
    const groups = groupProcesses(snap(0, samples), roots({
      terminals: [{ termId: 'gone', pid: 999, cwd: '/w' }, { termId: 'none', pid: null, cwd: '/w' }],
    }))
    expect(groups.terminals.get('gone')).toEqual([])
    expect(groups.terminals.has('none')).toBe(false)
  })

  it('父子成环不会死循环', () => {
    const groups = groupProcesses(snap(0, [p(10, 11, 0, 1), p(11, 10, 0, 1)]), roots())
    expect(groups.server.sort()).toEqual([10, 11])
  })
})

describe('usageOf', () => {
  const index = (samples: ProcSample[]) => new Map(samples.map((s) => [s.pid, s]))

  it('没有基线时 cpu 为 null，内存与进程数照常合计', () => {
    expect(usageOf([1, 2], index([p(1, 0, 100, 10), p(2, 1, 50, 20)]), undefined, 0, 4))
      .toEqual({ cpu: null, memory: 30, processes: 2 })
  })

  it('cpu 为时间差占 墙钟 × 核数 的百分比', () => {
    const before = index([p(1, 0, 1_000, 10, 1)])
    const after = index([p(1, 0, 2_000, 10, 1)])
    // 1000ms CPU / (2000ms × 4 核) = 12.5%
    expect(usageOf([1], after, before, 2_000, 4).cpu).toBeCloseTo(12.5)
  })

  it('新出现的进程与被复用 PID 的进程按全部 CPU 时间计，退出的进程不计', () => {
    const before = index([p(1, 0, 5_000, 10, 1), p(3, 0, 9_000, 10, 1)])
    const after = index([p(1, 0, 400, 10, 99_999), p(2, 0, 600, 10, 50)])
    // pid1 启动时间变了（复用）：400；pid2 新进程：600；pid3 已退出。
    expect(usageOf([1, 2, 3], after, before, 1_000, 1).cpu).toBeCloseTo(100)
  })

  it('结果限制在 0–100，macOS 启动时刻的秒级抖动不当作新进程', () => {
    const before = index([p(1, 0, 1_000, 1, 10_000)])
    const after = index([p(1, 0, 1_100, 1, 10_900)])
    expect(usageOf([1], after, before, 1_000, 1).cpu).toBeCloseTo(10)
    expect(usageOf([1], index([p(1, 0, 9e9, 1, 10_000)]), before, 1_000, 1).cpu).toBe(100)
  })

  it('空组 cpu 与 memory 均为 null', () => {
    expect(usageOf([], index([]), undefined, 0, 1)).toEqual({ cpu: null, memory: null, processes: 0 })
  })
})

describe('buildUsages', () => {
  it('Agent 类型没有进程时不出现；终端条目保留 cwd 与 agent', () => {
    const current = snap(2_000, [p(10, 1, 3_000, 100, 1), p(20, 10, 1_000, 50, 2)])
    const previous = snap(1_000, [p(10, 1, 2_000, 100, 1), p(20, 10, 500, 50, 2)])
    const r = roots({ terminals: [{ termId: 't', pid: 20, cwd: '/w', agent: 'pi' }] })
    const out = buildUsages(groupProcesses(current, r), r, { current, previous, cores: 2 })
    expect(out.agents).toEqual([])
    expect(out.terminals).toEqual([{ termId: 't', pid: 20, cwd: '/w', agent: 'pi', usage: { cpu: 25, memory: 50, processes: 1 } }])
    expect(out.server).toEqual({ cpu: 50, memory: 100, processes: 1 })
  })
})
