import { copyFile, lstat, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { transferScratch } from '../transferScratch'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { LegacyRow, LegacySnapshot } from './mapLegacy'

const LEGACY_DB_NAME = 'qingcode.db'
const LEGACY_APP_DIR = 'com.qingcode.app'
const LEGACY_SECRETS_FILE = 'ssh-secrets.json'
const RETIRED_SUFFIX = '.qn-imported'

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export function defaultLegacyDbPath(): string {
  const appData = process.env['APPDATA']
  const base = appData && appData !== '' ? appData : join(homedir(), '.config')
  return join(base, LEGACY_APP_DIR, LEGACY_DB_NAME)
}

export function isDefaultWindowsLegacyDb(dbPath: string, platform = process.platform): boolean {
  const appData = process.env['APPDATA']
  return platform === 'win32' && !!appData && isAbsolute(appData) &&
    resolve(dbPath).toLowerCase() === defaultLegacyDbPath().toLowerCase()
}

async function isLegacyDirectory(directory: string, userData: string, protectedPaths: readonly string[] = []): Promise<boolean> {
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('旧版数据目录不可安全清理')
  const root = await realpath(directory)
  const current = await realpath(userData).catch(() => resolve(userData))
  const overlaps = [current, ...protectedPaths.filter(isAbsolute)].some((entry) => {
    const path = relative(root, entry)
    return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
  })
  if (overlaps) {
    throw new Error('旧版数据目录不可安全清理')
  }
  return true
}

export async function purgeRetiredLegacyDirectory(userData: string): Promise<void> {
  const retired = dirname(defaultLegacyDbPath()) + RETIRED_SUFFIX
  if (await isLegacyDirectory(retired, userData)) {
    await rm(retired, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function discardLegacyWindowsProfile(userData: string, protectedPaths: readonly string[]): Promise<void> {
  const roaming = dirname(defaultLegacyDbPath())
  if (!await isLegacyDirectory(roaming, userData, protectedPaths)) return
  const localAppData = process.env['LOCALAPPDATA']
  if (localAppData && isAbsolute(localAppData)) {
    const local = join(localAppData, LEGACY_APP_DIR)
    if (await isLegacyDirectory(local, userData, protectedPaths) &&
      (await realpath(local)).toLowerCase() !== (await realpath(roaming)).toLowerCase()) {
      await rm(local, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  // 先整体移走旧库；若文件暂时被锁定，下次启动可重试清理这个已迁移目录。
  await purgeRetiredLegacyDirectory(userData)
  await rename(roaming, roaming + RETIRED_SUFFIX)
  await purgeRetiredLegacyDirectory(userData)
}

export async function legacyDbExists(dbPath: string): Promise<boolean> {
  try {
    return (await stat(dbPath)).isFile()
  } catch {
    return false
  }
}

export function parseSecretEntries(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key !== '' && typeof value === 'string' && value !== '') result[key] = value
  }
  return result
}

async function readSecretsFile(dbPath: string): Promise<Record<string, string> | null> {
  try {
    const text = await readFile(join(dirname(dbPath), LEGACY_SECRETS_FILE), 'utf8')
    const raw: unknown = JSON.parse(text)
    return isRecord(raw) ? parseSecretEntries(raw) : null
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null
  }
}

// 旧版可能仍在运行并持有 WAL：先复制 db/-wal/-shm 到临时目录，再只读打开副本。
export async function readLegacySnapshot(dbPath: string): Promise<LegacySnapshot> {
  if (!(await legacyDbExists(dbPath))) throw new Error('旧版数据库不存在')
  const sqlite = await import('node:sqlite').catch(() => null)
  if (!sqlite) throw new Error('当前 Node 不支持 node:sqlite，无法读取旧版数据')

  const temp = await transferScratch('legacy')
  const copy = join(temp, 'legacy.db')
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        await copyFile(`${dbPath}${suffix}`, `${copy}${suffix}`)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (suffix === '' || code !== 'ENOENT') throw err
      }
    }
    const db = new sqlite.DatabaseSync(copy, { readOnly: true })
    let connections: LegacyRow[] = []
    let projects: LegacyRow[] = []
    try {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('ssh_connections', 'projects')").all()
      const names = new Set(tables.map((row) => row.name))
      if (!names.size) throw new Error('文件不包含旧版 QingCode 数据表')
      // 旧版允许缺表；表存在时必须成功读取，避免把损坏的数据库当作空库清理。
      if (names.has('ssh_connections')) connections = db.prepare('SELECT * FROM ssh_connections').all() as LegacyRow[]
      if (names.has('projects')) projects = db.prepare('SELECT * FROM projects').all() as LegacyRow[]
    } finally {
      db.close()
    }
    const secrets = await readSecretsFile(dbPath)
    return { connections, projects, secrets: secrets ?? {}, ...(secrets === null ? { secretsReadFailed: true } : {}) }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
