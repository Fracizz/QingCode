import { describe, expect, it } from 'vitest'
import type { SystemProcessesResult, TermInfo } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { buildResourceView, formatCpu, formatMemory, projectForPath, sumUsage, terminalLabels } from './resourceModel'

const MiB = 1024 ** 2
const usage = (memory: number | null, cpu: number | null = 1) => ({ cpu, memory, processes: 1 })
const project = (id: string, path: string, name = id): Project => ({ id, targetId: 't', name, path, lastOpenedAt: 0, trusted: true })
const term = (termId: string, cwd: string, extra: Partial<TermInfo> = {}): TermInfo => ({
  termId, cwd, shell: 'C:\\Windows\\System32\\pwsh.exe', args: [], pid: 1, backend: 'conpty', supportsResize: true,
  alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 0, ...extra,
} as TermInfo)

describe('sumUsage', () => {
  it('全部未知时保持 null，部分已知时只合计已知值', () => {
    expect(sumUsage([usage(null, null), usage(null, null)])).toEqual({ cpu: null, memory: null, processes: 2 })
    expect(sumUsage([usage(10, null), usage(null, 2)])).toEqual({ cpu: 2, memory: 10, processes: 2 })
  })
})

describe('projectForPath', () => {
  const projects = [project('a', 'D:\\code\\app'), project('b', 'D:\\code\\app\\packages\\ui'), project('c', '/home/u/x')]
  it('Windows 路径不区分大小写，嵌套项目取最深的', () => {
    expect(projectForPath('d:/Code/App/src', projects)?.id).toBe('a')
    expect(projectForPath('D:\\code\\app\\packages\\ui\\src', projects)?.id).toBe('b')
  })
  it('只按目录边界匹配', () => {
    expect(projectForPath('D:\\code\\apple', projects)).toBeUndefined()
    expect(projectForPath('/home/u/x', projects)?.id).toBe('c')
  })
})

describe('terminalLabels', () => {
  it('Agent 终端用会话标题，shell 按同目录启动先后编号', () => {
    const labels = terminalLabels([
      term('s2', 'D:\\p', { startedAt: 2 }),
      term('s1', 'D:\\p', { startedAt: 1 }),
      term('a1', 'D:\\p', { startedAt: 3, agent: { kind: 'claude' } as TermInfo['agent'] }),
      term('a2', 'D:\\p', { startedAt: 4, agent: { kind: 'codex' } as TermInfo['agent'] }),
    ], { a1: '修复登录' })
    expect(labels.get('s1')).toBe('pwsh.exe 1')
    expect(labels.get('s2')).toBe('pwsh.exe 2')
    expect(labels.get('a1')).toBe('修复登录')
    expect(labels.get('a2')).toBe('新对话')
  })
})

describe('buildResourceView', () => {
  const processes: SystemProcessesResult = {
    collectedAt: 0, memoryMetric: 'working-set', memoryUsed: 8000 * MiB, memoryTotal: 16000 * MiB, cpuUsage: 10, cpuThreads: 8,
    server: usage(100 * MiB),
    terminals: [
      { termId: 's1', pid: 1, cwd: 'D:\\code\\app', usage: usage(50 * MiB) },
      { termId: 'a1', pid: 2, cwd: 'D:\\code\\app\\src', agent: 'claude', usage: usage(300 * MiB) },
      { termId: 'x1', pid: 3, cwd: 'C:\\Users\\me', usage: usage(20 * MiB) },
    ],
    agents: [{ agent: 'codex', usage: usage(200 * MiB) }],
  }

  it('终端按项目归组，三类内存分别合计', () => {
    const view = buildResourceView({
      processes,
      app: { main: usage(150 * MiB), renderer: usage(400 * MiB), other: usage(null) },
      terminals: [],
      projects: [project('app', 'D:\\code\\app', 'App')],
      titles: {},
    })
    expect(view.summary).toEqual({ qingcode: 650 * MiB, agents: 500 * MiB, terminals: 70 * MiB })
    expect(view.groups.map((group) => group.label)).toEqual(['App', 'me', '对话 Agent', 'QingCode'])
    const app = view.groups[0]!
    expect(app.usage.memory).toBe(350 * MiB)
    // 组内按内存从高到低。
    expect(app.rows.map((row) => row.termId)).toEqual(['a1', 's1'])
    expect(view.groups.at(-1)!.rows.map((row) => row.key)).toEqual(['service', 'app:main', 'app:renderer', 'app:other'])
  })

  it('远程目标没有应用进程，QingCode 组只有目标服务', () => {
    const view = buildResourceView({ processes: { ...processes, agents: [] }, app: null, terminals: [], projects: [], titles: {} })
    expect(view.groups.some((group) => group.kind === 'agents')).toBe(false)
    expect(view.groups.at(-1)!.rows.map((row) => row.key)).toEqual(['service'])
    expect(view.summary.qingcode).toBe(100 * MiB)
  })
})

describe('格式化', () => {
  it('内存与 CPU', () => {
    expect(formatMemory(null)).toBe('—')
    expect(formatMemory(72 * MiB)).toBe('72 MiB')
    expect(formatMemory(1.5 * 1024 * MiB)).toBe('1.5 GiB')
    expect(formatMemory(2 * 1024 * MiB)).toBe('2 GiB')
    expect(formatCpu(null)).toBe('—')
    expect(formatCpu(0)).toBe('0%')
    expect(formatCpu(3.25)).toBe('3.3%')
    expect(formatCpu(42.6)).toBe('43%')
  })
})
