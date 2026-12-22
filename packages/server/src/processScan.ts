import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { readFile, readdir } from 'node:fs/promises'
import { cpus, totalmem } from 'node:os'
import type { SystemProcessesResult } from '@qn/protocol'
import { parseCpuInfoMhz, parsePsProcesses, parseProcStat, parseWindowsCpuMhz, parseWindowsProcesses } from './processParse'
import { buildUsages, groupProcesses, type ProcessRoots, type ProcSample, type ProcSnapshot } from './processTree'
import { availableMemory, averageCpuMhz, cpuUsage, sampleCpu, type CpuSample } from './systemMetrics'
import { encodePowerShell, windowsPowerShell } from './terminal/windowsConptyHost'

// system.processes 的 I/O：异步扫描全机进程并计算占用。
// 全部走异步 spawn 或 fs.promises，不阻塞事件循环；不读取进程名与命令行。

const SCAN_TIMEOUT_MS = 5_000
/** 上一次快照超过这个时间就不再当作 CPU 基线，避免把很久以前的平均值当作当前负载。 */
const BASELINE_MAX_AGE_MS = 2 * 60 * 1000
/** 间隔过短的两次采样 CPU 时间差太小、噪声大，直接复用上一次结果。 */
const REUSE_WITHIN_MS = 1_000
const PROC_CONCURRENCY = 64

/** startedAt/finishedAt 为扫描实际取数的单调时刻；缺省时由采样器用调用前后的时刻代替。 */
export type ScanResult = { samples: ProcSample[]; cpuMhz?: number | null; startedAt?: number; finishedAt?: number }

const END_MARKER = 'QN_END'
const READY_MARKER = 'QN_READY'
const IDLE_EXIT_MS = 60_000
/** PowerShell 冷启动在慢机器上就要 2～3 秒，首次扫描放宽超时；之后每次约 0.2 秒。 */
const COLD_TIMEOUT_MS = 15_000

// 常驻循环：每收到一行输入就扫一遍并以 END_MARKER 收尾，省掉每次约 2 秒的 PowerShell 启动。
// 只输出数字，不含进程名；CreationDate 缺失的进程（空闲进程）跳过。stdin 关闭时循环自然结束。
// os.cpus() 在 Windows 上只有标称频率，所以当前频率由性能计数器换算：标称频率 × 两次采样间的平均性能百分比。
// 首次请求没有上一次采样，以进程扫描前后为窗口。
const WINDOWS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
function Read-CpuPerf { Get-CimInstance Win32_PerfRawData_Counters_ProcessorInformation -Filter "Name='_Total'" -Property ProcessorFrequency,PercentProcessorPerformance,PercentProcessorPerformance_Base }
$last = $null
'${READY_MARKER}'
[Console]::Out.Flush()
while ($null -ne [Console]::In.ReadLine()) {
  if (-not $last) { $last = Read-CpuPerf }
  Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate | ForEach-Object {
    if ($_.CreationDate) { '{0} {1} {2} {3} {4}' -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, ($_.KernelModeTime + $_.UserModeTime), $_.CreationDate.ToFileTimeUtc() }
  }
  $perf = Read-CpuPerf
  if ($last -and $perf) {
    $base = [double]$perf.PercentProcessorPerformance_Base - [double]$last.PercentProcessorPerformance_Base
    $value = [double]$perf.PercentProcessorPerformance - [double]$last.PercentProcessorPerformance
    if ($base -gt 0 -and $value -gt 0) { 'QN_MHZ {0}' -f [long]($perf.ProcessorFrequency * $value / $base / 100) }
  }
  $last = $perf
  '${END_MARKER}'
}`

/** 运行扫描命令并收集 stdout；超时即终止。 */
function runCapture(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let settled = false
    const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'], ...(env ? { env } : {}) })
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(stdout)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Error('process_scan_timeout'))
    }, SCAN_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.on('error', (error) => finish(error))
    child.on('close', (status) => (status === 0 ? finish() : finish(new Error(`process_scan_exit_${status}`))))
  })
}

export type TimedOutput = { text: string; /** 请求真正开始处理与结束的单调时刻（毫秒），不含冷启动 */ startedAt: number; finishedAt: number }

export type PersistentScannerOptions = {
  /** 子进程启动后先输出 READY 行再开始读请求（冷启动不计入采样时刻） */
  ready?: boolean
  command: string
  args: string[]
  timeoutMs?: number
  coldTimeoutMs?: number
  idleMs?: number
}

/**
 * 常驻子进程：每次 scan() 往 stdin 写一行，读 stdout 直到 END_MARKER 行。
 * 请求串行；超时、出错或子进程退出时终止并丢弃，下次 scan 重新拉起；空闲 idleMs 后主动退出。
 */
export function createPersistentScanner(options: PersistentScannerOptions): { scan(): Promise<TimedOutput>; close(): void } {
  const timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS
  const coldTimeoutMs = options.coldTimeoutMs ?? COLD_TIMEOUT_MS
  const idleMs = options.idleMs ?? IDLE_EXIT_MS
  let child: ChildProcessByStdio<Writable, Readable, null> | undefined
  let idleTimer: NodeJS.Timeout | undefined
  let queue: Promise<unknown> = Promise.resolve()

  const close = (): void => {
    clearTimeout(idleTimer)
    const current = child
    child = undefined
    if (!current) return
    current.stdin.end()
    current.kill()
  }

  const once = (): Promise<TimedOutput> => new Promise((resolve, reject) => {
    clearTimeout(idleTimer)
    const cold = child === undefined
    if (!child) {
      const fresh = spawn(options.command, options.args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
      fresh.stdout.setEncoding('utf8')
      fresh.stdin.on('error', () => {})
      // 空闲期间子进程自己退出时也要丢弃，否则下次会写进已关闭的管道。
      fresh.once('close', () => { if (child === fresh) child = undefined })
      child = fresh
    }
    const proc = child
    let output = ''
    let settled = false
    let awaitingReady = cold && options.ready === true
    let startedAt = performance.now()
    const done = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      proc.stdout.off('data', onData)
      proc.off('close', onClose)
      proc.off('error', onError)
      if (error) {
        if (child === proc) close()
        reject(error)
        return
      }
      idleTimer = setTimeout(close, idleMs)
      idleTimer.unref()
      resolve({ text: output, startedAt, finishedAt: performance.now() })
    }
    const request = (): void => {
      startedAt = performance.now()
      proc.stdin.write('\n')
    }
    const onData = (chunk: string): void => {
      output += chunk
      if (awaitingReady) {
        const at = output.indexOf(READY_MARKER)
        if (at < 0) return
        output = output.slice(at + READY_MARKER.length)
        awaitingReady = false
        request()
      }
      const end = output.indexOf(END_MARKER)
      if (end >= 0) {
        output = output.slice(0, end)
        done()
      }
    }
    const onClose = (): void => done(new Error('process_scan_exit'))
    const onError = (error: Error): void => done(error)
    const timer = setTimeout(() => done(new Error('process_scan_timeout')), cold ? coldTimeoutMs : timeoutMs)
    proc.stdout.on('data', onData)
    proc.once('close', onClose)
    proc.once('error', onError)
    if (!awaitingReady) request()
  })

  return {
    scan: () => {
      const result = queue.then(once, once)
      queue = result.catch(() => {})
      return result
    },
    close,
  }
}

let windowsScanner: ReturnType<typeof createPersistentScanner> | undefined

/** daemon 退出时调用，释放常驻的 PowerShell。 */
export function closeProcessScanner(): void {
  windowsScanner?.close()
  windowsScanner = undefined
}

async function scanWindows(): Promise<ScanResult> {
  windowsScanner ??= createPersistentScanner({
    command: windowsPowerShell(),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
    ready: true,
  })
  const { text, startedAt, finishedAt } = await windowsScanner.scan()
  return { samples: parseWindowsProcesses(text), cpuMhz: parseWindowsCpuMhz(text), startedAt, finishedAt }
}

let pageSizeCache: number | undefined

/** 用自身 RSS 与 statm 页数的比值推算页大小（4 KiB / 16 KiB / 64 KiB），省掉 getconf 子进程。 */
async function pageSize(): Promise<number> {
  if (pageSizeCache) return pageSizeCache
  try {
    const pages = Number((await readFile('/proc/self/statm', 'utf8')).split(' ')[1])
    const ratio = process.memoryUsage().rss / pages
    pageSizeCache = [4096, 16384, 65536].reduce((best, size) => (Math.abs(size - ratio) < Math.abs(best - ratio) ? size : best))
  } catch {
    pageSizeCache = 4096
  }
  return pageSizeCache
}

/**
 * os.cpus() 只读 cpufreq，虚拟机和 WSL 没有这个目录，频率恒为 0，所以优先读 /proc/cpuinfo。
 * 一次异步读取即可拿到全部核心；ARM 的 cpuinfo 没有频率，再退回 os.cpus()。
 */
async function linuxCpuMhz(): Promise<number | null> {
  const text = await readFile('/proc/cpuinfo', 'utf8').catch(() => '')
  return averageCpuMhz(parseCpuInfoMhz(text)) ?? averageCpuMhz(cpus().map((core) => core.speed))
}

async function scanLinux(): Promise<ScanResult> {
  // 频率与进程扫描并行读取，不拉长采样时间。
  const mhz = linuxCpuMhz()
  const [entries, size] = await Promise.all([readdir('/proc'), pageSize()])
  const pids = entries.filter((name) => /^\d+$/.test(name))
  const samples: ProcSample[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < pids.length) {
      const pid = pids[next++]!
      // 进程可能在读取前后退出，读不到就跳过。
      const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
      const sample = text ? parseProcStat(text, size) : null
      if (sample) samples.push(sample)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROC_CONCURRENCY, pids.length) }, worker))
  return { samples, cpuMhz: await mhz }
}

async function scanPs(): Promise<ScanResult> {
  const output = await runCapture('ps', ['-axo', 'pid=,ppid=,time=,rss=,etime='], { ...process.env, LC_ALL: 'C' })
  return { samples: parsePsProcesses(output, Date.now()) }
}

export async function scanProcesses(platform: NodeJS.Platform = process.platform): Promise<ScanResult> {
  if (platform === 'win32') return scanWindows()
  if (platform === 'linux') return scanLinux()
  return scanPs()
}

type Sampled = {
  current: ProcSnapshot
  previous?: ProcSnapshot
  cpu: number | null
  threads: number
  cpuMhz: number | null
  finishedAt: number
}

export interface ProcessSamplerDeps {
  scan(): Promise<ScanResult>
  /** 单调毫秒时钟 */
  now(): number
  cpuSample(): CpuSample
  availableMemory(): Promise<number>
  totalMemory(): number
  platform: NodeJS.Platform
  onError?(error: unknown): void
}

export function defaultProcessSamplerDeps(onError?: (error: unknown) => void): ProcessSamplerDeps {
  return {
    scan: () => scanProcesses(),
    now: () => performance.now(),
    cpuSample: sampleCpu,
    availableMemory,
    totalMemory: totalmem,
    platform: process.platform,
    ...(onError ? { onError } : {}),
  }
}

/**
 * 同一个 daemon 共用一个实例：并发请求共用在途扫描，1 秒内的重复请求复用上一次结果；
 * 上一次快照作为 CPU 基线，首次调用 cpu 为 null。
 */
export function createProcessSampler(deps: ProcessSamplerDeps = defaultProcessSamplerDeps()) {
  let last: { snapshot: ProcSnapshot; cpuSample: CpuSample } | undefined
  let latest: Sampled | undefined
  let pending: Promise<Sampled> | undefined

  const sample = async (): Promise<Sampled> => {
    const startedAt = deps.now()
    const scanned = await deps.scan().catch((error: unknown): ScanResult => {
      // 扫描失败时退化为空快照，界面显示无数据，不让整个请求失败。
      deps.onError?.(error)
      return { samples: [] }
    })
    const finishedAt = deps.now()
    const { samples } = scanned
    const current: ProcSnapshot = { atMs: ((scanned.startedAt ?? startedAt) + (scanned.finishedAt ?? finishedAt)) / 2, samples }
    const cpuAfter = deps.cpuSample()
    const usable = last && current.atMs - last.snapshot.atMs <= BASELINE_MAX_AGE_MS && samples.length > 0 ? last : undefined
    // 整机 CPU 与进程 CPU 共用同一个基线窗口，数值才能互相对照。
    const cpu = usable ? cpuUsage(usable.cpuSample, cpuAfter) : null
    if (samples.length > 0) last = { snapshot: current, cpuSample: cpuAfter }
    return { current, ...(usable ? { previous: usable.snapshot } : {}), cpu, threads: cpuAfter.threads, cpuMhz: scanned.cpuMhz ?? null, finishedAt }
  }

  const shared = (): Promise<Sampled> => {
    if (latest && deps.now() - latest.finishedAt < REUSE_WITHIN_MS) return Promise.resolve(latest)
    pending ??= sample().then((result) => { latest = result; return result }).finally(() => { pending = undefined })
    return pending
  }

  return {
    async read(rootsOf: () => ProcessRoots): Promise<SystemProcessesResult> {
      const [sampled, available] = await Promise.all([shared(), deps.availableMemory()])
      // 扫描结束后再取归属，期间新开的终端也能被归到正确的组。
      const roots = rootsOf()
      const groups = groupProcesses(sampled.current, roots)
      const usages = buildUsages(groups, roots, {
        current: sampled.current,
        ...(sampled.previous ? { previous: sampled.previous } : {}),
        cores: sampled.threads,
      })
      const memoryTotal = deps.totalMemory()
      return {
        collectedAt: Date.now(),
        memoryMetric: deps.platform === 'win32' ? 'working-set' : 'rss',
        memoryUsed: Math.max(0, memoryTotal - available),
        memoryTotal,
        cpuUsage: sampled.cpu,
        cpuThreads: sampled.threads,
        cpuFrequencyMhz: sampled.cpuMhz,
        ...usages,
      }
    },
  }
}

export type ProcessSampler = ReturnType<typeof createProcessSampler>
