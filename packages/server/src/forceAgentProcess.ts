import { execFile } from 'node:child_process'
import { AgentHostError } from './agentHost'
import { scanProcesses } from './processScan'
import { descendantsOf, isSameProcess, type ProcSample } from './processTree'

type AgentProcess = {
  readonly pid?: number
  kill(signal: NodeJS.Signals): unknown
}

export interface ForceAgentDeps {
  platform: NodeJS.Platform
  /** Agent 的父进程，即本 daemon。用来确认扫描到的 PID 仍是自己启动的进程。 */
  daemonPid: number
  scan(): Promise<ProcSample[]>
  signal(pid: number, signal: NodeJS.Signals | 0): void
  timeoutMs: number
}

const defaultDeps: ForceAgentDeps = {
  platform: process.platform,
  daemonPid: process.pid,
  scan: async () => (await scanProcesses()).samples,
  signal: (pid, signal) => { process.kill(pid, signal) },
  timeoutMs: 5000,
}
const POLL_MS = 50

/** 强制结束后仍有进程存活。remaining 供调用方重试时继续处理，此时根进程可能已经退出。 */
export class AgentStillRunningError extends AgentHostError {
  constructor(agent: string, readonly remaining: readonly ProcSample[], rootPid?: number) {
    const pids = remaining.length ? remaining.map(({ pid }) => pid) : rootPid === undefined ? [] : [rootPid]
    super('agent_still_running', pids.length
      ? `${agent} 的旧进程未退出（PID ${pids.join('、')}），请重试或在目标机上结束该进程`
      : `无法确认 ${agent} 的旧进程已退出，请重试`)
  }
}

/**
 * 强制结束 Agent 及其全部子进程，确认都退出后才返回，否则抛出 AgentStillRunningError。
 * npm 安装的 codex 是 Node 外壳，真正的 app-server 是它的子进程。SIGKILL 不能被外壳转发，
 * 只结束外壳会留下仍在运行的 app-server。
 */
export async function forceAgentProcess(
  child: AgentProcess | null,
  onExit: (listener: () => void) => () => void,
  agent: string,
  lingering: readonly ProcSample[] = [],
  deps: ForceAgentDeps = defaultDeps,
): Promise<void> {
  let unsubscribe: (() => void) | undefined
  let rootExited = child === null
  // 扫描期间进程可能自行退出，须先订阅。
  if (child) unsubscribe = onExit(() => { rootExited = true })
  try {
    let tree: ProcSample[] = [...lingering]
    let scanned = true
    if (deps.platform !== 'win32' && child?.pid !== undefined) {
      try {
        tree.push(...descendantsOf(await deps.scan(), child.pid, deps.daemonPid))
      } catch {
        scanned = false
      }
    }
    if (child && !rootExited) await sendForceSignal(child, deps)
    tree = tree.filter(({ pid }) => signalled(pid, 'SIGKILL', deps))
    const deadline = Date.now() + deps.timeoutMs
    for (;;) {
      tree = await stillAlive(tree, deps)
      if (rootExited && tree.length === 0) break
      if (Date.now() >= deadline) throw new AgentStillRunningError(agent, tree, rootExited ? undefined : child?.pid)
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
    // 读不到进程列表时只能结束根进程，不能声称子进程也已退出。
    if (!scanned) throw new AgentStillRunningError(agent, [])
  } finally {
    unsubscribe?.()
  }
}

/** 进程已退出，或属于其他用户（如 sudo 启动的命令）而无权结束时返回 false。 */
function signalled(pid: number, signal: NodeJS.Signals | 0, deps: ForceAgentDeps): boolean {
  try {
    deps.signal(pid, signal)
    return true
  } catch {
    return false
  }
}

async function stillAlive(tree: ProcSample[], deps: ForceAgentDeps): Promise<ProcSample[]> {
  const present = tree.filter(({ pid }) => signalled(pid, 0, deps))
  if (present.length === 0) return present
  // PID 仍可寻址时，还要排除等待回收的僵尸进程和已被其他进程复用的 PID。
  const samples = await deps.scan().catch(() => null)
  if (!samples) return present
  const current = new Map(samples.map((sample) => [sample.pid, sample]))
  return present.filter((sample) => {
    const now = current.get(sample.pid)
    return now !== undefined && !now.zombie && isSameProcess(sample, now)
  })
}

async function sendForceSignal(child: AgentProcess, deps: ForceAgentDeps): Promise<void> {
  if (deps.platform === 'win32' && child.pid !== undefined) {
    // npm 或 PowerShell shim 可能是父进程，Windows 要连同真正的 Agent 一起结束。
    const killed = await new Promise<boolean>((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 3000, windowsHide: true },
        (error) => resolve(error === null))
    })
    if (killed) return
  }
  child.kill('SIGKILL')
}
