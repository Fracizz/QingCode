import fs from 'node:fs'
import path from 'node:path'

// 升级失败时的退路：每次启动成功后留一份当前版本的副本，新版起不来就用它恢复服务。
// 本机升级会覆盖安装目录里的 qn-server.cjs，因此不能只记路径。

const GOOD_DIR = 'last-good'
const GOOD_RECORD = 'last-good.json'
const FAILURE_FILE = 'upgrade-failed.json'
const SCRIPT_NAME = 'qn-server.cjs'
const CONPTY_DIR = 'conpty'
/** 同一版本启动失败后，这段时间内不再自动重试，避免反复中断可用的旧版。强制更新不受限。 */
export const UPGRADE_RETRY_MS = 6 * 60 * 60_000
/** 读取方会拒绝未知版本号的状态文件。新版试运行可能已迁移它们，恢复旧版时要一并还原。 */
const VERSIONED_STATE_FILES = ['schedules.json']

export interface GoodServer {
  version: string
  script: string
  program: string
}

export interface UpgradeFailure {
  version: string
  at: number
  reason: string
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function writeAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

export function readGoodServer(runDir: string): GoodServer | null {
  const directory = path.join(runDir, GOOD_DIR)
  const record = readJson(path.join(directory, GOOD_RECORD))
  if (typeof record?.version !== 'string' || typeof record.dir !== 'string' || typeof record.program !== 'string' ||
    path.basename(record.dir) !== record.dir) return null
  const script = path.join(directory, record.dir, SCRIPT_NAME)
  if (!fs.statSync(script, { throwIfNoEntry: false })?.isFile()) return null
  // Node 或应用升级后原程序可能已不在，用当前程序运行旧脚本。
  const program = fs.existsSync(record.program) ? record.program : process.execPath
  return { version: record.version, script, program }
}

/**
 * 本机安装包把预编译的 ConPTY 放在脚本旁边，终端按脚本所在目录加载。脚本换目录时要一起带走，
 * 否则会静默退回启动较慢的系统 ConPTY。远端部署没有这个目录。复制失败不影响服务启动。
 */
export function copyConPty(script: string, directory: string): boolean {
  const source = path.join(path.dirname(script), CONPTY_DIR)
  const destination = path.join(directory, CONPTY_DIR)
  const tmp = `${destination}.${process.pid}.tmp`
  try {
    if (!fs.existsSync(source) || fs.existsSync(destination)) return true
    fs.cpSync(source, tmp, { recursive: true })
    fs.renameSync(tmp, destination)
    return true
  } catch {
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // 残留的临时目录不会被加载。
    }
    return false
  }
}

/** 保存失败只会让下次升级没有退路，不影响本次启动。 */
export function saveGoodServer(runDir: string, server: GoodServer): void {
  if (readGoodServer(runDir)?.version === server.version) return
  const directory = path.join(runDir, GOOD_DIR)
  // 按版本分目录：恢复出来的旧版 daemon 运行期间仍会用自己的脚本拉起子进程，不能原地覆盖。
  const dir = server.version.replace(/[^A-Za-z0-9._-]/g, '_')
  try {
    fs.mkdirSync(path.join(directory, dir), { recursive: true, mode: 0o700 })
    writeAtomic(path.join(directory, dir, SCRIPT_NAME), fs.readFileSync(server.script))
    copyConPty(server.script, path.join(directory, dir))
    writeAtomic(path.join(directory, GOOD_RECORD), JSON.stringify({ version: server.version, dir, program: server.program }))
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== dir) fs.rmSync(path.join(directory, entry.name), { recursive: true, force: true })
    }
  } catch {
    // 磁盘已满或目录只读时没有退路，仍按原流程运行。
  }
}

/** 该版本仍在冷却期内的失败记录。 */
export function recentUpgradeFailure(runDir: string, version: string, now = Date.now()): UpgradeFailure | null {
  const record = readJson(path.join(runDir, FAILURE_FILE))
  if (record?.version !== version || typeof record.at !== 'number' || typeof record.reason !== 'string') return null
  return now >= record.at && now - record.at < UPGRADE_RETRY_MS ? { version, at: record.at, reason: record.reason } : null
}

export function writeUpgradeFailure(runDir: string, failure: UpgradeFailure): void {
  try {
    writeAtomic(path.join(runDir, FAILURE_FILE), JSON.stringify(failure))
  } catch {
    // 记录只用于冷却，写失败不影响恢复结果。
  }
}

export function clearUpgradeFailure(runDir: string): void {
  try {
    fs.rmSync(path.join(runDir, FAILURE_FILE), { force: true })
  } catch {
    // 残留记录只对失败的那个版本生效，且会过期。
  }
}

/** 试运行前调用，返回的函数把被改动的状态文件还原。 */
export function snapshotVersionedState(stateDir: string): () => void {
  const read = (file: string): Buffer | null => {
    try {
      return fs.readFileSync(file)
    } catch {
      return null
    }
  }
  const saved = VERSIONED_STATE_FILES.map((name) => path.join(stateDir, name)).map((file) => ({ file, data: read(file) }))
  return () => {
    for (const { file, data } of saved) {
      if (data && !read(file)?.equals(data)) writeAtomic(file, data)
    }
  }
}
