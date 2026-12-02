import { execFile } from 'node:child_process'

type AgentProcess = {
  readonly pid?: number
  kill(signal: NodeJS.Signals): unknown
}

export async function forceAgentProcess(
  child: AgentProcess,
  onExit: (listener: () => void) => () => void,
  timeoutMessage: string,
): Promise<void> {
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const exited = new Promise<void>((resolve, reject) => {
    unsubscribe = onExit(resolve)
    timer = setTimeout(() => reject(new Error(timeoutMessage)), 5000)
  })
  try {
    await Promise.all([exited, sendForceSignal(child)])
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
  }
}

async function sendForceSignal(child: AgentProcess): Promise<void> {
  if (process.platform === 'win32' && child.pid !== undefined) {
    // npm 或 PowerShell shim 可能是父进程，Windows 要连同真正的 Agent 一起结束。
    const killed = await new Promise<boolean>((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 3000, windowsHide: true },
        (error) => resolve(error === null))
    })
    if (killed) return
  }
  child.kill('SIGKILL')
}
