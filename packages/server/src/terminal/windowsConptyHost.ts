// Windows 终端宿主的编译缓存。每次经 PowerShell + Add-Type 启动 ConPTY 桥要 2～3.5 秒，
// 这里把同一份 C# 一次性编译成独立 exe（约 9 KB）并按源码哈希缓存，之后打开终端直接运行它。
// 不随安装包分发：Windows 自带的 PowerShell 与 .NET Framework 编译器即可编译，本机与 SSH 远端走同一条路。
// 编译或运行失败时由调用方回退到 PowerShell 桥。
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONPTY_SOURCE } from './windowsSystemPtyScript'

const COMPILE_TIMEOUT_MS = 60_000
const FILE_PREFIX = 'qn-conpty-'

/** 源码变化即换文件名，旧版 daemon 与新版互不覆盖。 */
export const CONPTY_HOST_HASH = createHash('sha256').update(CONPTY_SOURCE).digest('hex').slice(0, 16)

// 输出路径经环境变量传入，避免拼进命令行时的引号转义问题。
const COMPILE_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
try {
  Add-Type -OutputType ConsoleApplication -OutputAssembly $env:QN_CONPTY_OUT -TypeDefinition @'
${CONPTY_SOURCE}
'@
  exit 0
} catch {
  exit 1
}
`

export function windowsPowerShell(): string {
  return path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
}

export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function conptyHostFile(dir: string): string {
  return path.join(dir, `${FILE_PREFIX}${CONPTY_HOST_HASH}.exe`)
}

export interface ConptyHostOptions {
  dir?: string
  /** 编译入口（测试注入）：把 exe 写到 out，成功 resolve，失败 reject */
  compile?: (out: string) => Promise<void>
}

export interface ConptyHost {
  /** 已就绪时返回 exe 路径；未就绪返回 null（不等待，调用方此次走 PowerShell 桥）。 */
  ready(): string | null
  /** 确保 exe 存在，并发调用共用一次编译；失败返回 null，本进程内不再重试。 */
  prepare(): Promise<string | null>
  /** exe 无法运行（如被安全软件拦截）时调用，本进程内改回 PowerShell 桥。 */
  markBroken(): void
}

function compileWithPowerShell(out: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(COMPILE_SCRIPT)], {
      env: { ...process.env, QN_CONPTY_OUT: out },
      windowsHide: true,
      stdio: 'ignore',
    })
    const timer = setTimeout(() => child.kill(), COMPILE_TIMEOUT_MS)
    timer.unref()
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`编译退出码 ${code}`))
    })
  })
}

function usable(file: string): boolean {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/** 清掉旧哈希留下的 exe；仍被旧 daemon 占用的删不掉，下次再清。 */
async function removeStale(dir: string, keep: string): Promise<void> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  await Promise.all(names
    .filter((name) => name.startsWith(FILE_PREFIX) && path.join(dir, name) !== keep)
    .map((name) => fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {})))
}

export function createConptyHost(options: ConptyHostOptions = {}): ConptyHost {
  const dir = options.dir ?? path.join(os.homedir(), '.qingcode', 'conpty')
  const file = conptyHostFile(dir)
  const compile = options.compile ?? compileWithPowerShell
  let state: 'unknown' | 'ready' | 'broken' = 'unknown'
  let pending: Promise<string | null> | null = null

  const build = async (): Promise<string | null> => {
    if (usable(file)) return file
    // 先写临时文件再改名：其他 daemon 只会看到完整的 exe。
    const temp = path.join(dir, `${FILE_PREFIX}${CONPTY_HOST_HASH}.${randomBytes(4).toString('hex')}.tmp.exe`)
    try {
      await fs.promises.mkdir(dir, { recursive: true })
      await compile(temp)
      if (!usable(temp)) return null
      await fs.promises.rename(temp, file).catch((error: unknown) => {
        // 另一个 daemon 已经放好同一版本（且可能正在运行而无法覆盖）时沿用它。
        if (!usable(file)) throw error
      })
      void removeStale(dir, file)
      return usable(file) ? file : null
    } catch {
      return null
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => {})
    }
  }

  return {
    ready() {
      if (state === 'unknown' && usable(file)) state = 'ready'
      return state === 'ready' ? file : null
    },
    prepare() {
      if (state === 'broken') return Promise.resolve(null)
      if (state === 'ready') return Promise.resolve(file)
      pending ??= build().then((result) => {
        if (result && state === 'unknown') state = 'ready'
        if (!result) state = 'broken'
        return state === 'ready' ? file : null
      })
      return pending
    },
    markBroken() {
      state = 'broken'
    },
  }
}

let defaultHost: ConptyHost | null = null

/** daemon 进程级单例。 */
export function conptyHost(): ConptyHost {
  defaultHost ??= createConptyHost()
  return defaultHost
}
