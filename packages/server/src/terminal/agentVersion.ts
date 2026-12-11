// 终端按实际启动的 CLI 版本选用官方参数，Claude 也据此登记 Hook。
// 按可执行文件路径与修改时间缓存，CLI 升级后自动重新探测。
import fs from 'node:fs'
import { readVersionAsync, type VersionCommand } from '../versionProbe'

export type ReadVersion = (spec: VersionCommand) => Promise<string>

export function createTerminalVersionProbe(
  read: ReadVersion = (spec) => readVersionAsync(spec),
  commandFor = (file: string): VersionCommand => {
    // .cmd/.bat 包装只能经 cmd 运行；路径加引号以容纳空格。
    return /\.(cmd|bat)$/i.test(file) ? { command: `"${file}"`, shell: true } : { command: file }
  },
): (file: string | null) => Promise<string | undefined> {
  const cache = new Map<string, { mtime: number; version: Promise<string | undefined> }>()
  return async (file) => {
    if (!file) return undefined
    let mtime: number
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      return undefined
    }
    const hit = cache.get(file)
    if (hit && hit.mtime === mtime) return hit.version
    const version = read(commandFor(file))
      .then((value) => (value === 'unknown' ? undefined : value))
      .catch(() => undefined)
    cache.set(file, { mtime, version })
    // 偶发超时不该一直记为未知：失败的结果不留缓存，下次启动再探测。
    void version.then((value) => {
      if (value === undefined && cache.get(file)?.version === version) cache.delete(file)
    })
    return version
  }
}
