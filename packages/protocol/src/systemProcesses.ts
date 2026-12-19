import type { AgentKind } from './messages'

/** 进程资源采集（RPC `system.processes`）：只含数值与归属，不含进程名、命令行。 */
export type ProcessUsage = {
  /** 占整机 CPU 的百分比（0–100，与 system.metrics 口径一致）；首次采样或不可用为 null */
  cpu: number | null
  /** 字节；Windows 为工作集，其余为 RSS；不可用为 null */
  memory: number | null
  /** 合计进程数 */
  processes: number
}

export type ProcessTerminalEntry = {
  termId: string
  pid: number | null
  cwd: string
  /** Agent 终端（TermInfo.agent）的 Agent 类型；普通 shell 缺省 */
  agent?: AgentKind
  usage: ProcessUsage
}

export type ProcessAgentEntry = { agent: AgentKind; usage: ProcessUsage }

export type SystemProcessesResult = {
  collectedAt: number
  memoryMetric: 'working-set' | 'rss'
  memoryUsed: number
  memoryTotal: number
  cpuUsage: number | null
  cpuThreads: number
  /** 各核心当前频率的平均值（MHz）；平台读不到时为 null，旧目标服务没有此字段 */
  cpuFrequencyMhz?: number | null
  /** QingCode 服务自身：daemon 进程及未归属到终端/对话 Agent 的子孙进程（ConPTY 宿主、桥接等） */
  server: ProcessUsage
  /** 存活的终端，每个终端合计其 shell 进程整棵子树 */
  terminals: ProcessTerminalEntry[]
  /** 对话模式（非终端）Agent 进程按类型合计；没有运行进程的类型不出现 */
  agents: ProcessAgentEntry[]
}
