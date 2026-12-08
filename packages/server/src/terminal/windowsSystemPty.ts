import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { PtyEvents, type PtyBackendImpl, type PtyProcess, type PtySpawnOptions } from './backend'
import { termError } from './logic'
import { raiseInteractivePriority } from '../processPriority'
import { conptyHost, encodePowerShell, windowsPowerShell, type ConptyHost } from './windowsConptyHost'
import { CONPTY_SCRIPT } from './windowsSystemPtyScript'

const READY_TIMEOUT_MS = 15_000
const CLOSE_TIMEOUT_MS = 3_000
const COMMAND = encodePowerShell(CONPTY_SCRIPT)

// CreateProcessW 接收命令行，按 Windows argv 规则转义。参数不会交给 PowerShell 解释。
function quoteArg(value: string): string {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"'
}

function dimensions(cols: number, rows: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeInt16LE(cols)
  buffer.writeInt16LE(rows, 2)
  return buffer
}

function lengthPrefix(length: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeInt32LE(length)
  return buffer
}

/** 缓存的宿主 exe 没能跑到创建 ConPTY 这一步（被拦截、损坏等），可以改用 PowerShell 桥重试。 */
class HostLaunchError extends Error {}

type Bridge = { file: string; args: string[]; host: boolean }

/**
 * Windows 系统 ConPTY 后端。优先运行编译缓存的宿主 exe（省掉每次 2～3.5 秒的 PowerShell 启动与 C# 编译），
 * 未就绪时这一次仍走 PowerShell 桥并在后台编译；exe 启动失败则回退 PowerShell 桥。两种桥的管道协议相同。
 */
export function createWindowsSystemPty(host: () => ConptyHost = conptyHost): PtyBackendImpl {
  return {
    name: 'conpty',
    supportsResize: true,
    async spawn(options) {
      const powershell: Bridge = {
        file: windowsPowerShell(),
        args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', COMMAND],
        host: false,
      }
      const cache = host()
      const exe = cache.ready()
      if (!exe) {
        void cache.prepare()
        return spawnBridge(powershell, options)
      }
      try {
        return await spawnBridge({ file: exe, args: [], host: true }, options)
      } catch (error) {
        if (!(error instanceof HostLaunchError)) throw error
        const proc = await spawnBridge(powershell, options)
        // PowerShell 桥能用而 exe 不能，问题在 exe 本身，本进程内不再尝试。
        cache.markBroken()
        return proc
      }
    },
  }
}

export const windowsSystemPty: PtyBackendImpl = createWindowsSystemPty()

function spawnBridge(bridge: Bridge, { shell, args, cwd, env, cols, rows }: PtySpawnOptions): Promise<PtyProcess> {
  const commandLine = Buffer.from([shell, ...args].map(quoteArg).join(' '), 'utf8')
  const events = new PtyEvents()
  let pid: number | null = null
  let closing: ReturnType<typeof setTimeout> | undefined
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(bridge.file, bridge.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      // 宿主 exe 被策略拦截时 spawn 可能同步抛出。
      reject(bridge.host ? new HostLaunchError() : termError('term_spawn_failed', '无法启动 Windows ConPTY 终端'))
      return
    }
    // 桥只转发按键与输出，调高优先级让 CPU 满载时输入不被饿住；shell 由桥创建，仍是普通优先级。
    raiseInteractivePriority(child.pid)
    // 输入帧用字节数区分按键和 resize，stdin 结束后由桥关闭 ConPTY。
    const proc: PtyProcess = {
      backend: 'conpty',
      supportsResize: true,
      get pid() { return pid },
      onData: (listener) => events.onData(listener),
      onExit: (listener) => events.onExit(listener),
      write(data) {
        if (!events.exited && !closing && data.length && child.stdin.writable) {
          child.stdin.write(Buffer.concat([lengthPrefix(data.length), data]))
        }
      },
      pendingWriteBytes: () => child.stdin.writableLength,
      resize(cols, rows) {
        if (events.exited || closing || !child.stdin.writable) return false
        child.stdin.write(Buffer.concat([lengthPrefix(0), dimensions(cols, rows)]))
        return true
      },
      kill() {
        if (events.exited || closing) return
        child.stdin.end()
        closing = setTimeout(() => child.kill(), CLOSE_TIMEOUT_MS)
        closing.unref()
      },
    }

    child.stdin.on('error', () => {})
    child.stdout.on('data', (data: Buffer) => events.data(data))
    let status = ''
    const unavailable = () => termError('pty_unavailable', '无法使用 Windows ConPTY，请确认目标系统支持 ConPTY，且 Windows PowerShell 可运行')
    const readyTimer = setTimeout(() => {
      proc.kill()
      reject(termError('term_spawn_failed', 'Windows ConPTY 启动超时'))
    }, READY_TIMEOUT_MS)
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      if (pid !== null || status.length >= 4096) return
      status += data
      // stderr 只用于就绪标记。PowerShell 的原始诊断可能含路径或环境，不向客户端转发。
      const ready = /^ready (\d+)\r?\n/m.exec(status)
      if (!ready || closing) return
      pid = Number(ready[1])
      clearTimeout(readyTimer)
      resolve(proc)
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(readyTimer)
      if (bridge.host) reject(new HostLaunchError())
      else reject(error.code === 'ENOENT' ? unavailable() : termError('term_spawn_failed', '无法启动 Windows ConPTY 终端'))
    })
    // stdout 读完后再派发退出，保证最后一帧进入回放缓冲。
    child.once('close', (code, signal) => {
      clearTimeout(readyTimer)
      clearTimeout(closing)
      if (pid === null) {
        // 已输出 conpty 标记说明桥本身正常、是命令启动失败，换桥也没用。
        const started = /^conpty\r?$/m.test(status)
        reject(started ? termError('term_spawn_failed', '无法启动 Windows ConPTY 终端')
          : bridge.host ? new HostLaunchError() : unavailable())
      }
      events.exit({ code, signal })
    })
    child.stdin.write(Buffer.concat([dimensions(cols, rows), lengthPrefix(commandLine.length), commandLine]))
  })
}
