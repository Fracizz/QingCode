import fsp, { readdir } from 'node:fs/promises'
import os from 'node:os'
import type { FsEntry } from '@qn/protocol'
import { nativeAgentCwd } from './workspace/paths'

const MAX_ENTRIES = 2000

const DRIVE_PROBE_TIMEOUT_MS = 500
// A、B 是软驱盘符，探测可能很慢，直接跳过。
const DRIVE_LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZ'

async function availableBlocks(root: string): Promise<number> {
  return (await fsp.statfs(root)).bavail
}

/** 列出可写的 Windows 盘符。光盘和挂载的 ISO 可用空间为 0，不能放项目，一并排除。 */
export async function listDrives(
  available: (root: string) => Promise<number> = availableBlocks,
  timeoutMs = DRIVE_PROBE_TIMEOUT_MS,
): Promise<string[]> {
  const found = await Promise.all([...DRIVE_LETTERS].map(async (letter) => {
    const root = `${letter}:\\`
    let timer: NodeJS.Timeout | undefined
    try {
      // 断开的网络盘可能长时间无响应，超时按不可用处理。
      const blocks = await Promise.race([
        available(root),
        new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), timeoutMs) }),
      ])
      return blocks > 0 ? root : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }))
  return found.filter((root) => root !== null)
}

export async function fsHome(platform: string = process.platform): Promise<{ path: string; drives?: string[] }> {
  const path = os.homedir()
  return platform === 'win32' ? { path, drives: await listDrives() } : { path }
}

export interface FsListOptions {
  path: string
  dirsOnly?: boolean
}

/** dirsOnly 保留符号链接：浏览目录时无法不 stat 就判断它是否指向目录。 */
export async function fsList(options: FsListOptions): Promise<{ path: string; entries: FsEntry[] }> {
  // 旧版 SSH 项目可能传 `/D:/x`；读取用本机路径，回包仍回显请求路径，便于调用方按原值匹配。
  const dirents = await readdir(nativeAgentCwd(options.path), { withFileTypes: true })
  const entries: FsEntry[] = []
  for (const dirent of dirents) {
    const kind: FsEntry['kind'] = dirent.isDirectory()
      ? 'dir'
      : dirent.isSymbolicLink()
        ? 'symlink'
        : 'file'
    if (options.dirsOnly && kind === 'file') continue
    entries.push({ name: dirent.name, kind })
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { path: options.path, entries: entries.slice(0, MAX_ENTRIES) }
}
