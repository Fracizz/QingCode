import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DAY_MS, isStoragePolicy, readStoragePolicy } from '../../../../packages/server/src/storagePolicy'
import type { StorageApi, StorageGroup, StoragePolicy, StorageSnapshot } from '../shared/storage'

type Entry = {
  file: string
  group: StorageGroup
  bytes: number
  mtime: number
  ino: number
  protected: () => boolean
}

const installer = /^QingCode-Next-\d+\.\d+\.\d+(?:-[\w.-]+)?-x64(?:-offline)?\.exe$/
const runtime = /^node-v\d+\.\d+\.\d+-(?:linux|darwin|win)-(?:x64|arm64)(?:-musl)?\.(?:zip|tar\.gz)$/
const runtimePart = /\.[\da-f-]{36}\.tmp$/
const log = /^(?:desktop|daemon)\.log(?:\.1|\.\d+-\d+-\d+)?$/
const scratch = /^qn-(?:runtime|server|ssh-node|legacy)-[a-zA-Z0-9]{6}$/
const scratchFile = /^(?:node|node-download|qn-server\.cjs\.br|legacy\.db(?:-shm|-wal)?)$/

async function list(dir: string) {
  try {
    if (!(await lstat(dir)).isDirectory()) return []
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

// 只接受程序自己生成的目录与文件名。用户预置的 node-runtime、插件和导入报表不参与清理。
export function createStorage(
  userData: string, stateDir: string, updateInUse: (file: string) => boolean,
): StorageApi & { maintain(): Promise<StorageSnapshot> } {
  const run = join(stateDir, 'run')
  const updates = join(userData, 'app-updates')
  const downloads = join(userData, 'runtime-downloads')
  const transfers = join(userData, 'transfer-cache')
  const settings = join(stateDir, 'storage-policy.json')

  async function execute(action: 'inspect' | 'clean' | 'save' | 'maintain', next?: StoragePolicy) {
    if (action === 'save') {
      if (!isStoragePolicy(next)) throw new Error('Invalid storage settings')
      const { logDays, downloadDays, limitMiB } = next
      await mkdir(stateDir, { recursive: true, mode: 0o700 })
      const temp = settings + '.' + randomUUID()
      try {
        await writeFile(temp, JSON.stringify({ logDays, downloadDays, limitMiB }), { flag: 'wx', mode: 0o600 })
        await rename(temp, settings)
      } finally {
        await rm(temp, { force: true }).catch(() => undefined)
      }
    }
    const policy = readStoragePolicy(stateDir)
    const empty = () => ({ bytes: 0, removable: 0 })
    const groups = { logs: empty(), downloads: empty(), scratch: empty() }
    const now = Date.now()
    const entries: Entry[] = []
    const staleDirs: string[] = []
    let failed = 0
    let freed = 0
    async function add(dir: string, name: string, group: StorageGroup, locked = false) {
      const file = join(dir, name)
      const stat = await lstat(file).catch(() => undefined)
      if (!stat?.isFile()) return
      entries.push({
        file, group, bytes: stat.size, mtime: stat.mtimeMs, ino: stat.ino,
        protected: () => locked || (group === 'downloads' && stat.nlink > 1) || (dir === updates && updateInUse(file)),
      })
    }

    for (const { name } of await list(run)) {
      if (log.test(name)) await add(run, name, 'logs', name.endsWith('.log'))
    }
    const logs = join(userData, 'logs')
    for (const { name } of await list(logs)) {
      if (name === 'crash.log' || name === 'crash.log.1') await add(logs, name, 'logs', name === 'crash.log')
    }
    for (const { name } of await list(updates)) {
      if (installer.test(name)) await add(updates, name, 'downloads')
    }
    for (const { name } of await list(downloads)) {
      if (runtime.test(name)) await add(downloads, name, 'downloads')
      else if (runtimePart.test(name) && runtime.test(name.replace(runtimePart, ''))) {
        await add(downloads, name, 'scratch')
      }
    }
    for (const parent of await list(transfers)) {
      if (!parent.isDirectory() || !scratch.test(parent.name)) continue
      const dir = join(transfers, parent.name)
      const info = await lstat(dir).catch(() => undefined)
      if (!info?.isDirectory()) continue
      const recent = info.mtimeMs > now - DAY_MS
      if (!recent) staleDirs.push(dir)
      for (const { name } of await list(dir)) {
        if (scratchFile.test(name)) await add(dir, name, 'scratch', recent)
      }
    }

    // 时间先到先清。剩余缓存按新到旧保留，正在使用的文件不受手动清理或容量限制影响。
    let remaining = policy.limitMiB * 1024 * 1024
    const logCutoff = (Math.floor(now / DAY_MS) - policy.logDays + 1) * DAY_MS
    for (const item of entries.sort((a, b) => b.mtime - a.mtime)) {
      const group = groups[item.group]
      const locked = item.protected() || (item.group === 'scratch' && item.mtime > now - DAY_MS)
      const expired = item.group === 'logs' ? item.mtime < logCutoff
        : item.group === 'scratch' || item.mtime <= now - policy.downloadDays * DAY_MS
      if (!locked && !expired && item.group === 'downloads') remaining -= item.bytes
      if (action !== 'inspect' && !locked && (action === 'clean' || expired || (item.group === 'downloads' && remaining < 0))) {
        try {
          const check = await lstat(item.file)
          if (check.isFile() && check.ino === item.ino && check.mtimeMs === item.mtime && check.size === item.bytes &&
              !item.protected() && (item.group !== 'downloads' || check.nlink === 1)) {
            await unlink(item.file)
            freed += item.bytes
            continue
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          failed++
        }
      }
      group.bytes += item.bytes
      if (!locked) group.removable += item.bytes
    }
    if (action !== 'inspect') {
      for (const dir of staleDirs) await rmdir(dir).catch(() => undefined)
    }
    return { groups, policy, failed, freed }
  }

  let pending = Promise.resolve()
  const enqueue = (action: Parameters<typeof execute>[0], next?: StoragePolicy) => {
    const result = pending.then(() => execute(action, next))
    pending = result.then(() => undefined, () => undefined)
    return result
  }
  return {
    inspect: () => enqueue('inspect'), maintain: () => enqueue('maintain'),
    clean: () => enqueue('clean'), save: (policy) => enqueue('save', policy),
  }
}
