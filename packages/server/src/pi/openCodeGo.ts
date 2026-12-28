import { spawn, type ChildProcess } from 'node:child_process'
import type { OpenCodeGoProvider, OpenCodeGoQuota, OpenCodeGoWindow } from '@qn/protocol'
import { asRecord } from '../agentV2'
import { wrapCommand } from '../codexHost'
import { withCompanionNode } from '../nodePath'
import type { PiExecutable } from './resolve'

export function parseOpenCodeGoUsage(value: unknown): OpenCodeGoQuota {
  const usage = asRecord(asRecord(value)?.usage)
  const windows: OpenCodeGoWindow[] = []
  for (const period of ['rolling', 'weekly', 'monthly'] as const) {
    const item = asRecord(usage?.[period])
    if (!item || typeof item.percent !== 'number' || !Number.isFinite(item.percent) || item.percent < 0) continue
    const reset = typeof item.resetsAt === 'string' ? Date.parse(item.resetsAt) : NaN
    windows.push({
      period, usedPercent: item.percent, limited: item.status === 'rate-limited',
      resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : null,
    })
  }
  return windows.length ? { windows } : { error: 'empty' }
}

function exitCode(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', resolve)
  })
}

async function query(pi: PiExecutable, provider: OpenCodeGoProvider): Promise<OpenCodeGoQuota> {
  // 旧 pi 可能把不认识的子命令当成提示词。
  const version = /^(\d+)\.(\d+)\./.exec(pi.version)
  if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 6)) {
    return { error: 'unsupported' }
  }
  const args = ['auth', 'print-api-key', '--provider', provider, '--offline']
  const spec = pi.shell ? wrapCommand(pi.path, args) : { command: pi.command, args: [...pi.args, ...args], windowsVerbatimArguments: false }
  const options = { windowsHide: true, timeout: 12_000, killSignal: 'SIGKILL' as const }
  const auth = spawn(spec.command, spec.args, {
    ...options, env: withCompanionNode(process.env, spec.command),
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const authExit = exitCode(auth)
  try {
    // curl 直接继承 pi 的输出句柄。daemon 不读取、不拼接密钥，不使用用户的 curl 配置或跟随跳转。
    const curl = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '-q', '--silent', '--max-time', '10', '--max-filesize', '65536',
      '--variable', 'key@-', '--expand-header', 'Authorization: Bearer {{key:trim}}',
      '--header', 'Accept: application/json', '--write-out', '\\n%{http_code}',
      'https://opencode.ai/zen/go/v1/usage',
    ], { ...options, stdio: [auth.stdout, 'pipe', 'ignore'] })
    auth.stdout.destroy()
    const curlExit = exitCode(curl)
    let output = ''
    curl.stdout!.setEncoding('utf8').on('data', (part: string) => {
      if (output.length < 65536) output += part
    })
    const [code, authCode] = await Promise.all([curlExit, authExit])
    if (code === 2 || code === null) return { error: 'unsupported' }
    if (code !== 0) return { error: 'unavailable' }
    const status = output.slice(-3)
    if (authCode !== 0 || status === '401') return { error: 'auth' }
    if (status === '403') return { error: 'forbidden' }
    if (status !== '200') return { error: 'unavailable' }
    return parseOpenCodeGoUsage(JSON.parse(output.slice(0, -3)))
  } finally {
    auth.stdout.destroy()
    if (auth.exitCode === null) auth.kill('SIGKILL')
  }
}

export function createOpenCodeGoReader(run = query) {
  const pending = new Map<OpenCodeGoProvider, Promise<OpenCodeGoQuota>>()
  return (pi: PiExecutable, provider: OpenCodeGoProvider): Promise<OpenCodeGoQuota> => {
    const existing = pending.get(provider)
    if (existing) return existing
    const task = run(pi, provider).catch((): OpenCodeGoQuota => ({ error: 'unavailable' }))
      .finally(() => pending.delete(provider))
    pending.set(provider, task)
    return task
  }
}
