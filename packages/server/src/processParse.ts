import type { ProcSample } from './processTree'

// system.processes 各平台扫描输出的解析（纯函数）。只取数值，不读取进程名与命令行。

/** Windows：每行 `pid ppid 工作集字节 内核+用户时间(100ns) 创建时间(FileTime,100ns)`。 */
export function parseWindowsProcesses(output: string): ProcSample[] {
  const samples: ProcSample[] = []
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 4) continue
    const [pid, ppid, memory, cpu100ns, created] = fields.map(Number)
    if (![pid, ppid, memory, cpu100ns].every((value) => Number.isFinite(value))) continue
    // 0 号（空闲）与 4 号（System）进程不属于任何归集对象。
    if (pid! <= 4) continue
    const startMs = created !== undefined && Number.isFinite(created) && created > 0 ? created / 10_000 : undefined
    samples.push({ pid: pid!, ppid: ppid!, memory: memory!, cpuMs: cpu100ns! / 10_000, ...(startMs !== undefined ? { startMs } : {}) })
  }
  return samples
}

/** Windows：`QN_MHZ <频率>` 一行，缺失或无效时为 null。 */
export function parseWindowsCpuMhz(output: string): number | null {
  const mhz = Number(/^QN_MHZ (\d+)\s*$/m.exec(output)?.[1])
  return mhz > 0 ? mhz : null
}

/** Linux：/proc/cpuinfo 中各核心的 `cpu MHz`；ARM 等平台没有这一行，返回空数组。 */
export function parseCpuInfoMhz(text: string): number[] {
  return Array.from(text.matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm), (match) => Number(match[1]))
}

/**
 * Linux：/proc/[pid]/stat 一行。comm 可以含空格和括号，所以从最后一个 `)` 之后切字段。
 * 返回 pid 以外的字段；utime/stime/starttime 的单位是时钟节拍，rss 是页数。
 */
export function parseProcStat(text: string, pageSize: number, ticksPerSecond = 100): ProcSample | null {
  const close = text.lastIndexOf(')')
  const open = text.indexOf('(')
  if (close < 0 || open < 0) return null
  const pid = Number(text.slice(0, open).trim())
  const rest = text.slice(close + 1).trim().split(' ')
  // rest[0] 是第 3 个字段 state，所以第 N 个字段在 rest[N - 3]。
  const ppid = Number(rest[1])
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  const starttime = Number(rest[19])
  const rssPages = Number(rest[21])
  if (![pid, ppid, utime, stime, starttime, rssPages].every((value) => Number.isFinite(value))) return null
  const msPerTick = 1000 / ticksPerSecond
  return {
    pid,
    ppid,
    cpuMs: (utime + stime) * msPerTick,
    memory: Math.max(0, rssPages) * pageSize,
    startMs: starttime * msPerTick,
    ...(rest[0] === 'Z' ? { zombie: true as const } : {}),
  }
}

/** ps 的 `[[dd-]hh:]mm:ss[.ff]`（time 与 etime）换算为毫秒；格式不符返回 null。 */
export function parsePsDuration(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim())
  if (!match) return null
  const days = Number(match[1] ?? 0)
  const hours = Number(match[2] ?? 0)
  return ((days * 24 + hours) * 60 + Number(match[3])) * 60_000 + Number(match[4]) * 1000
}

/** macOS 等：`ps -axo pid=,ppid=,time=,rss=,etime=`，rss 单位 KiB。 */
export function parsePsProcesses(output: string, nowMs: number): ProcSample[] {
  const samples: ProcSample[] = []
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 5) continue
    const pid = Number(fields[0])
    const ppid = Number(fields[1])
    const cpuMs = parsePsDuration(fields[2]!)
    const rss = Number(fields[3])
    const elapsed = parsePsDuration(fields[4]!)
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rss) || cpuMs === null) continue
    samples.push({ pid, ppid, cpuMs, memory: rss * 1024, ...(elapsed !== null ? { startMs: nowMs - elapsed } : {}) })
  }
  return samples
}
