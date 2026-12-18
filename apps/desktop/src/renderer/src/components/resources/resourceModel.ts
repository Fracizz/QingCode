import { t } from '@qn/codex-client'
import type { AgentKind, ProcessUsage, SystemProcessesResult, TermInfo } from '@qn/protocol'
import type { AppMetrics, Project } from '../../../../shared/backendApi'
import { agentLabel } from '../../lib/agents'
import { terminalPathKey } from '../../features/terminal/terminalModel'

// 资源面板的纯逻辑：把目标机的进程采样、本机应用进程与终端列表整理成「汇总 + 分组树」。

export type ResourceRow = {
  key: string
  label: string
  usage: ProcessUsage
  kind: 'terminal' | 'agent' | 'service' | 'app'
  agent?: AgentKind
  /** 终端行可结束 */
  termId?: string
}

export type ResourceGroup = {
  key: string
  label: string
  /** 悬停提示：项目路径或终端目录 */
  path?: string
  kind: 'project' | 'agents' | 'qingcode'
  usage: ProcessUsage
  rows: ResourceRow[]
}

/** 三类内存（字节），比例条按三者之和计算 */
export type ResourceSummary = { qingcode: number; agents: number; terminals: number }

export type ResourceView = { summary: ResourceSummary; groups: ResourceGroup[] }

const EMPTY_USAGE: ProcessUsage = { cpu: null, memory: null, processes: 0 }

/** 合计：全部为 null 时保持 null（未知不能当成 0 显示）。 */
export function sumUsage(list: readonly ProcessUsage[]): ProcessUsage {
  let cpu: number | null = null
  let memory: number | null = null
  let processes = 0
  for (const usage of list) {
    if (usage.cpu !== null) cpu = (cpu ?? 0) + usage.cpu
    if (usage.memory !== null) memory = (memory ?? 0) + usage.memory
    processes += usage.processes
  }
  return { cpu, memory, processes }
}

const byMemory = (left: { usage: ProcessUsage }, right: { usage: ProcessUsage }) =>
  (right.usage.memory ?? -1) - (left.usage.memory ?? -1)

/** 守护进程只给出 cwd，没有后端类型：盘符或反斜杠视为 Windows 路径。 */
function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:/.test(path) || path.includes('\\')
}

/** 终端目录落在哪个项目里；嵌套项目取最深的一个。 */
export function projectForPath(cwd: string, projects: readonly Project[]): Project | undefined {
  const windows = isWindowsPath(cwd)
  const key = terminalPathKey(cwd, windows)
  let best: Project | undefined
  let bestLength = -1
  for (const project of projects) {
    const base = terminalPathKey(project.path, windows).replace(/\/+$/, '')
    if (key !== base && !key.startsWith(`${base}/`)) continue
    if (base.length > bestLength) {
      best = project
      bestLength = base.length
    }
  }
  return best
}

/** 与终端标签同名：Agent 终端用会话标题，普通 shell 用「程序名 序号」，序号按同目录启动先后。 */
export function terminalLabels(terminals: readonly TermInfo[], titles: Readonly<Record<string, string>>): Map<string, string> {
  const labels = new Map<string, string>()
  const byCwd = new Map<string, TermInfo[]>()
  for (const info of terminals) {
    const key = terminalPathKey(info.cwd, info.backend === 'conpty')
    byCwd.set(key, [...byCwd.get(key) ?? [], info])
  }
  for (const group of byCwd.values()) {
    const sorted = [...group].sort((left, right) => left.startedAt - right.startedAt)
    sorted.forEach((info, index) => {
      if (info.agent) {
        labels.set(info.termId, titles[info.termId] ?? t('新对话'))
        return
      }
      const name = info.shell.split(/[\\/]/).at(-1) || t('终端')
      labels.set(info.termId, `${name} ${index + 1}`)
    })
  }
  return labels
}

export function buildResourceView(input: {
  processes: SystemProcessesResult
  app?: AppMetrics | null
  terminals: readonly TermInfo[]
  projects: readonly Project[]
  titles: Readonly<Record<string, string>>
}): ResourceView {
  const { processes, app, projects } = input
  const labels = terminalLabels(input.terminals, input.titles)

  // 终端按项目归组；不属于任何项目的终端按目录单独成组。
  const projectGroups = new Map<string, ResourceGroup>()
  let agentMemory = 0
  let terminalMemory = 0
  for (const entry of processes.terminals) {
    const project = projectForPath(entry.cwd, projects)
    const groupKey = project ? `project:${project.id}` : `cwd:${terminalPathKey(entry.cwd, isWindowsPath(entry.cwd))}`
    const group = projectGroups.get(groupKey) ?? {
      key: groupKey,
      label: project?.name ?? (entry.cwd.split(/[\\/]/).filter(Boolean).at(-1) || entry.cwd),
      path: project?.path ?? entry.cwd,
      kind: 'project' as const,
      usage: EMPTY_USAGE,
      rows: [],
    }
    group.rows.push({
      key: `term:${entry.termId}`,
      label: labels.get(entry.termId) ?? (entry.agent ? `${agentLabel(entry.agent)} ${t('终端')}` : t('终端')),
      usage: entry.usage,
      kind: 'terminal',
      ...(entry.agent ? { agent: entry.agent } : {}),
      termId: entry.termId,
    })
    projectGroups.set(groupKey, group)
    if (entry.agent) agentMemory += entry.usage.memory ?? 0
    else terminalMemory += entry.usage.memory ?? 0
  }

  const groups: ResourceGroup[] = [...projectGroups.values()].map((group) => {
    group.rows.sort(byMemory)
    return { ...group, usage: sumUsage(group.rows.map((row) => row.usage)) }
  }).sort(byMemory)

  // 对话模式的 Agent 进程不归属具体项目，合为一组。
  if (processes.agents.length > 0) {
    const rows: ResourceRow[] = processes.agents.map((entry) => ({
      key: `agent:${entry.agent}`,
      label: t('{agent} 对话', { agent: agentLabel(entry.agent) }),
      usage: entry.usage,
      kind: 'agent' as const,
      agent: entry.agent,
    })).sort(byMemory)
    agentMemory += rows.reduce((total, row) => total + (row.usage.memory ?? 0), 0)
    groups.push({ key: 'agents', label: t('对话 Agent'), kind: 'agents', usage: sumUsage(rows.map((row) => row.usage)), rows })
  }

  const qingRows: ResourceRow[] = [
    { key: 'service', label: t('目标服务'), usage: processes.server, kind: 'service' },
    ...(app ? [
      { key: 'app:main', label: t('主进程'), usage: app.main, kind: 'app' as const },
      { key: 'app:renderer', label: t('界面进程'), usage: app.renderer, kind: 'app' as const },
      { key: 'app:other', label: t('其他进程'), usage: app.other, kind: 'app' as const },
    ] : []),
  ]
  const qingUsage = sumUsage(qingRows.map((row) => row.usage))
  groups.push({ key: 'qingcode', label: 'QingCode', kind: 'qingcode', usage: qingUsage, rows: qingRows })

  return {
    summary: { qingcode: qingUsage.memory ?? 0, agents: agentMemory, terminals: terminalMemory },
    groups,
  }
}

/** 与底栏资源胶囊一致的二进制单位；小于 1 GiB 用 MiB 整数。 */
export function formatMemory(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GiB`
  return `${Math.round(bytes / 1024 ** 2)} MiB`
}

export function formatFrequency(mhz: number): string {
  return `${(mhz / 1000).toFixed(2)} GHz`
}

export function formatCpu(cpu: number | null): string {
  if (cpu === null) return '—'
  return `${cpu < 10 ? cpu.toFixed(1).replace(/\.0$/, '') : Math.round(cpu)}%`
}
