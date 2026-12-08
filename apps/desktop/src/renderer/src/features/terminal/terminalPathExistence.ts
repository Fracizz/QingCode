/**
 * 终端正文里不带行号的路径先到目标机确认是文件，再显示为链接（借鉴 orca 的悬停时探测）。
 * 结果按路径缓存：确认存在的保留较久，不存在的很快过期，以便 Agent 刚写出的文件能尽快识别。
 */
const POSITIVE_TTL_MS = 5 * 60_000
const NEGATIVE_TTL_MS = 10_000
const MAX_ENTRIES = 512

type Entry = { isFile: boolean; checkedAt: number }

export type TerminalPathExistence = {
  /** 已知是文件返回 true，已知不是返回 false，未知或已过期返回 undefined。 */
  read: (path: string) => boolean | undefined
  /** 探测一批路径；同一路径正在探测时复用同一请求。 */
  probe: (paths: readonly string[]) => Promise<void>
}

export function createTerminalPathExistence(
  stat: (path: string) => Promise<{ kind: string }>,
  now: () => number = Date.now,
): TerminalPathExistence {
  const cache = new Map<string, Entry>()
  const inflight = new Map<string, Promise<void>>()

  const read = (path: string) => {
    const entry = cache.get(path)
    if (!entry) return undefined
    const ttl = entry.isFile ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS
    if (now() - entry.checkedAt >= ttl) {
      cache.delete(path)
      return undefined
    }
    return entry.isFile
  }

  const remember = (path: string, isFile: boolean) => {
    cache.delete(path)
    cache.set(path, { isFile, checkedAt: now() })
    // Map 保持插入顺序，超出上限时淘汰最早的记录。
    while (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  const probeOne = (path: string) => {
    const running = inflight.get(path)
    if (running) return running
    // 路径不存在、无权限或断线都按“不是文件”处理，短时间后可重试。
    const task = stat(path).then(({ kind }) => remember(path, kind === 'file'), () => remember(path, false))
      .finally(() => inflight.delete(path))
    inflight.set(path, task)
    return task
  }

  const probe = async (paths: readonly string[]) => {
    await Promise.all([...new Set(paths)].filter((path) => read(path) === undefined).map(probeOne))
  }

  return { read, probe }
}
