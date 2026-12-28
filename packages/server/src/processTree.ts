import type { AgentKind, ProcessAgentEntry, ProcessTerminalEntry, ProcessUsage } from '@qn/protocol'

// system.processes 的纯逻辑：把全机进程快照按“终端 / 对话 Agent / 服务自身”归集并换算 CPU。
// 不接触文件系统与子进程，扫描见 processScan.ts；不涉及进程名与命令行。

export type ProcSample = {
  pid: number
  ppid: number
  /** 累计 CPU 时间（毫秒，用户态 + 内核态） */
  cpuMs: number
  /** 字节：Windows 为工作集，其余为 RSS */
  memory: number
  /** 创建时刻（毫秒，仅在同一台机器内可比较），读不到为 undefined；用于识别 PID 复用 */
  startMs?: number
  /** 已退出、等待父进程回收（仅 Linux 提供） */
  zombie?: true
}

export type ProcSnapshot = {
  /** 采样时刻（毫秒，取扫描开始与结束的中点，单调递增即可） */
  atMs: number
  samples: ProcSample[]
}

export type TermRoot = { termId: string; pid: number | null; cwd: string; agent?: AgentKind }

export type AgentRoots = {
  agent: AgentKind
  /** 已知的进程 pid，按整棵子树归集 */
  pids: number[]
  /** 拿不到 pid 的存活进程数（Claude SDK 自己拉起 CLI），按 daemon 直接子进程推断 */
  unattributed: number
}

export type ProcessRoots = {
  daemonPid: number
  terminals: TermRoot[]
  /** 预热中的隐藏终端 pid，它们属于服务自身，不能被当成对话 Agent */
  spare: number[]
  agents: AgentRoots[]
}

export type ProcessGroups = {
  terminals: Map<string, number[]>
  agents: Map<AgentKind, number[]>
  server: number[]
}

/** 子进程创建时间比父进程早超过该值，视为父 PID 已被复用（容忍 macOS etime 的秒级取整）。 */
export const START_TOLERANCE_MS = 2000

function childrenOf(samples: readonly ProcSample[]): Map<number, ProcSample[]> {
  const byPid = new Map<number, ProcSample>()
  for (const sample of samples) byPid.set(sample.pid, sample)
  const children = new Map<number, ProcSample[]>()
  for (const sample of samples) {
    if (sample.ppid === sample.pid) continue
    const parent = byPid.get(sample.ppid)
    if (!parent) continue
    // 父进程比子进程晚创建，说明 ppid 指向的是复用同一 PID 的另一个进程。
    if (sample.startMs !== undefined && parent.startMs !== undefined && sample.startMs + START_TOLERANCE_MS < parent.startMs) continue
    const list = children.get(parent.pid)
    if (list) list.push(sample)
    else children.set(parent.pid, [sample])
  }
  return children
}

/** 两次扫描中的同一 PID 是否为同一个进程。macOS 的启动时刻由 etime 反推，会有秒级抖动，所以按容忍值比较。 */
export function isSameProcess(before: ProcSample, now: ProcSample): boolean {
  return before.startMs === undefined || now.startMs === undefined
    ? before.startMs === now.startMs
    : Math.abs(before.startMs - now.startMs) <= START_TOLERANCE_MS
}

/** root 的全部后代，不含 root。root 不是 parentPid 的子进程时说明 PID 已被复用，返回空数组。 */
export function descendantsOf(samples: readonly ProcSample[], root: number, parentPid: number): ProcSample[] {
  const byPid = new Map(samples.map((sample) => [sample.pid, sample]))
  if (byPid.get(root)?.ppid !== parentPid) return []
  return collect(root, new Set(byPid.keys()), childrenOf(samples), new Set())
    .filter((pid) => pid !== root).map((pid) => byPid.get(pid)!)
}

/** 从 root 出发收集未被认领的整棵子树；已认领的节点连同其子树都跳过。 */
function collect(root: number, present: ReadonlySet<number>, children: Map<number, ProcSample[]>, claimed: Set<number>): number[] {
  if (!present.has(root) || claimed.has(root)) return []
  const result: number[] = []
  const stack = [root]
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (claimed.has(pid)) continue
    claimed.add(pid)
    result.push(pid)
    for (const child of children.get(pid) ?? []) stack.push(child.pid)
  }
  return result
}

/**
 * 每个进程只归一处：终端优先，其次 Agent，剩余的 daemon 子树算服务自身。
 * Claude 的 CLI 由 SDK 直接拉起、没有 pid，按“daemon 未认领的直接子进程里最早启动的 N 个”推断，
 * N 为存活的 query 数；预热终端与已认领的进程不参与。
 */
export function groupProcesses(snapshot: ProcSnapshot, roots: ProcessRoots): ProcessGroups {
  const present = new Set(snapshot.samples.map((sample) => sample.pid))
  const children = childrenOf(snapshot.samples)
  const claimed = new Set<number>()
  const groups: ProcessGroups = { terminals: new Map(), agents: new Map(), server: [] }

  for (const term of roots.terminals) {
    if (term.pid === null) continue
    groups.terminals.set(term.termId, collect(term.pid, present, children, claimed))
  }

  const addAgent = (agent: AgentKind, pids: number[]): void => {
    if (pids.length === 0) return
    groups.agents.set(agent, [...(groups.agents.get(agent) ?? []), ...pids])
  }
  for (const entry of roots.agents) {
    for (const pid of entry.pids) addAgent(entry.agent, collect(pid, present, children, claimed))
  }
  const spare = new Set(roots.spare)
  const byPid = new Map(snapshot.samples.map((sample) => [sample.pid, sample]))
  for (const entry of roots.agents) {
    if (entry.unattributed <= 0) continue
    const candidates = (children.get(roots.daemonPid) ?? [])
      .filter((sample) => !claimed.has(sample.pid) && !spare.has(sample.pid))
      .sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity) || a.pid - b.pid)
      .slice(0, entry.unattributed)
    for (const candidate of candidates) addAgent(entry.agent, collect(byPid.get(candidate.pid)!.pid, present, children, claimed))
  }

  groups.server = collect(roots.daemonPid, present, children, claimed)
  return groups
}

const EMPTY_USAGE: ProcessUsage = { cpu: null, memory: null, processes: 0 }

/**
 * 一组进程的占用：memory 取当前合计；cpu 取两次快照的 CPU 时间差，占整机（墙钟 × 核数）的百分比。
 * 新出现的进程（或 PID 被复用）按启动以来的全部 CPU 时间计入。没有上一次快照时 cpu 为 null。
 */
export function usageOf(
  pids: readonly number[],
  current: ReadonlyMap<number, ProcSample>,
  previous: ReadonlyMap<number, ProcSample> | undefined,
  wallMs: number,
  cores: number,
): ProcessUsage {
  let memory = 0
  let count = 0
  let cpuMs = 0
  for (const pid of pids) {
    const now = current.get(pid)
    if (!now) continue
    count += 1
    memory += now.memory
    const before = previous?.get(pid)
    const same = before !== undefined && isSameProcess(before, now) && now.cpuMs >= before.cpuMs
    cpuMs += same ? now.cpuMs - before!.cpuMs : now.cpuMs
  }
  if (count === 0) return { ...EMPTY_USAGE }
  const cpu = previous && wallMs > 0 && cores > 0
    ? Math.min(100, Math.max(0, 100 * cpuMs / (wallMs * cores)))
    : null
  return { cpu, memory, processes: count }
}

export type UsageContext = {
  current: ProcSnapshot
  /** 上一次快照；缺省或过旧时 cpu 为 null */
  previous?: ProcSnapshot
  cores: number
}

export function buildUsages(
  groups: ProcessGroups,
  roots: ProcessRoots,
  ctx: UsageContext,
): { server: ProcessUsage; terminals: ProcessTerminalEntry[]; agents: ProcessAgentEntry[] } {
  const current = new Map(ctx.current.samples.map((sample) => [sample.pid, sample]))
  const previous = ctx.previous ? new Map(ctx.previous.samples.map((sample) => [sample.pid, sample])) : undefined
  const wallMs = ctx.previous ? ctx.current.atMs - ctx.previous.atMs : 0
  const usage = (pids: readonly number[]): ProcessUsage => usageOf(pids, current, previous, wallMs, ctx.cores)

  const terminals = roots.terminals.map((term): ProcessTerminalEntry => ({
    termId: term.termId,
    pid: term.pid,
    cwd: term.cwd,
    ...(term.agent ? { agent: term.agent } : {}),
    usage: usage(groups.terminals.get(term.termId) ?? []),
  }))
  const agents = (['codex', 'claude', 'pi'] as const).flatMap((agent): ProcessAgentEntry[] => {
    const pids = groups.agents.get(agent)
    return pids && pids.length > 0 ? [{ agent, usage: usage(pids) }] : []
  })
  return { server: usage(groups.server), terminals, agents }
}
