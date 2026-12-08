// 终端里启动的 Claude CLI 版本：决定 --settings 登记哪些 Hook（旧版遇到不认识的事件会作废整份设置）。
// 按可执行文件路径与修改时间缓存，CLI 升级后自动重新探测；探测失败记为未知，维持原有登记。
import fs from 'node:fs'
import { readVersionAsync, type VersionCommand } from '../versionProbe'

export type ReadVersion = (spec: VersionCommand) => Promise<string>

export function createClaudeVersionProbe(read: ReadVersion = (spec) => readVersionAsync(spec)): (file: string | null) => Promise<string | undefined> {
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
    // .cmd/.bat 包装只能经 cmd 运行；路径加引号以容纳空格。
    const script = /\.(cmd|bat)$/i.test(file)
    const version = read(script ? { command: `"${file}"`, shell: true } : { command: file })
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
