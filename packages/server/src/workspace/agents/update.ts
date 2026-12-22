import { spawn } from 'node:child_process'
import { AGENT_UPDATE_TIMEOUT_MS } from '@qn/protocol'
import type { AgentUpdateResult } from '@qn/protocol'
import { withCompanionNode } from '../../nodePath'
import type { NpmCommand } from './installLogic'
import { judgeUpdate, planUpdate, tailUpdateOutput, type UpdateParams } from './updateLogic'
import { findInstalled, npmCommand, type UpdatesChecker, type UpdatesDeps } from './updates'

// agent.update 的 I/O：用户确认后执行白名单里的官方升级命令，再用 --version 判定成败。
// 升级不开会话、不触发 hooks、不自动登录；命令输出只回给发起方，不写日志。

/** 超过这个时间没有任何输出就认为卡死并终止。 */
export const AGENT_UPDATE_IDLE_MS = 3 * 60 * 1000
const MAX_CAPTURE_BYTES = 64 * 1024

/** 升级失败带固定错误码；输出另行放在 detail 里，只回给发起方。 */
export class AgentUpdateError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: string) {
    super(detail ? `${message}\n${detail}` : message)
    this.name = 'AgentUpdateError'
  }
}

export type UpdateRun = { status: number | null; output: string; errorCode?: string; timedOut: boolean }

export type UpdateRunLimits = { totalMs: number; idleMs: number }

/** Windows 下 child.kill() 只杀 cmd.exe 本身，npm 与升级器会留下；用 taskkill 连子树一起结束。 */
function killTree(pid: number | undefined, platform: string, fallback: () => void): void {
  if (platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', fallback)
      return
    } catch {
      // 退回 child.kill
    }
  }
  fallback()
}

export function runUpdateCommand(spec: NpmCommand, limits: UpdateRunLimits): Promise<UpdateRun> {
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let settled = false
    let idleTimer: NodeJS.Timeout | undefined
    const finish = (run: UpdateRun): void => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(idleTimer)
      resolve(run)
    }
    // 继承 daemon 环境，沿用用户的代理与 npm 配置；参数只有常量，不经 shell。
    const child = spawn(spec.command, spec.args, {
      env: withCompanionNode(process.env, spec.command),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    const stop = (): void => {
      timedOut = true
      killTree(child.pid, process.platform, () => child.kill())
    }
    const totalTimer = setTimeout(stop, limits.totalMs)
    const armIdle = (): void => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(stop, limits.idleMs)
    }
    armIdle()
    const append = (chunk: Buffer): void => {
      armIdle()
      output = (output + chunk.toString('utf8')).slice(-MAX_CAPTURE_BYTES)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error: NodeJS.ErrnoException) => finish({ status: null, output, errorCode: error.code ?? 'UNKNOWN', timedOut }))
    child.on('close', (status) => finish({ status, output, timedOut }))
  })
}

export interface UpdateDeps {
  checker: UpdatesChecker
  updates: UpdatesDeps
  run(spec: NpmCommand, limits: UpdateRunLimits): Promise<UpdateRun>
}

export function defaultUpdateDeps(checker: UpdatesChecker, updates: UpdatesDeps): UpdateDeps {
  return { checker, updates, run: runUpdateCommand }
}

/**
 * 执行一次升级：先检测安装方式与版本，运行白名单命令，再重新读版本判定成败。
 * 退出码不参与判定（npm 的 EBUSY 等警告可能非零退出但已更新；自更新器可能返回 0 但没升级）。
 */
export async function updateAgent(
  params: UpdateParams,
  deps: UpdateDeps,
  limits: UpdateRunLimits = { totalMs: AGENT_UPDATE_TIMEOUT_MS, idleMs: AGENT_UPDATE_IDLE_MS },
): Promise<AgentUpdateResult> {
  const { agent } = params
  const inspected = await deps.checker.inspect(agent, params)
  const installed = inspected.installed
  if (!installed) throw new AgentUpdateError('not_installed', '目标机未找到该 Agent，请先安装')
  const { env } = deps.updates
  const plan = planUpdate(
    inspected.info, installed.path, npmCommand(deps.updates, installed.realPath), params.source, env.platform,
    process.env['ComSpec'] ?? 'cmd.exe',
  )
  if (!plan) throw new AgentUpdateError('not_runnable', '该安装方式暂不支持自动升级，请按提示的命令手动升级')

  const before = installed.version
  const run = await deps.run(plan.spec, limits)
  if (run.errorCode === 'ENOENT' && inspected.info.method === 'npm') {
    throw new AgentUpdateError('npm_missing', '目标机未找到 npm，请先安装 Node.js')
  }
  if (run.errorCode) throw new AgentUpdateError('update_failed', '无法启动升级命令')

  // 重新解析可执行文件：npm 升级后路径可能变化，也避免沿用旧进程的缓存。
  const after = (await findInstalled(agent, params.paths[agent], deps.updates))?.version
  const latest = inspected.info.latest
  const ok = judgeUpdate(before, after, latest)
  if (!ok && run.timedOut) throw new AgentUpdateError('update_timeout', '升级超时，请检查网络后重试')
  return {
    ok,
    command: plan.text,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    ...(latest ? { latest } : {}),
    ...(!ok ? { output: tailUpdateOutput(run.output) } : {}),
  }
}
