import type { AgentKind, ServerResult } from '@qn/protocol'
import { ServerClientError } from './serverClient'
import type { TargetLink } from './types'

const UPGRADE_CHECK_MS = 60_000
const STATUS_TIMEOUT_MS = 3_000
const IDLE_WAIT_MS = 60 * 60_000

async function optionalStatus<T>(link: TargetLink, method: string, fallback: T): Promise<T> {
  try {
    return await link.request(method, undefined, STATUS_TIMEOUT_MS) as T
  } catch (error) {
    if (error instanceof ServerClientError && error.code === 'method') return fallback
    throw error
  }
}

async function legacyAgentBusy(link: TargetLink, agent: AgentKind): Promise<boolean> {
  try {
    const status = await link.request('codex.status', agent === 'codex' ? undefined : { agent }, STATUS_TIMEOUT_MS) as
      ServerResult<'codex.status'>
    return status.activeTurns !== 0
  } catch (error) {
    // 仅有 Codex 的版本允许省略 agent；较早的多 Agent 版本可能还不识别 pi。
    if (agent !== 'codex' && error instanceof ServerClientError && (error.code === 'params' || error.code === 'method')) {
      return false
    }
    throw error
  }
}

async function legacyIsIdle(link: TargetLink): Promise<boolean> {
  const [codex, claude, pi, { terminals }, { runs }, schedules] = await Promise.all([
    legacyAgentBusy(link, 'codex'),
    legacyAgentBusy(link, 'claude'),
    legacyAgentBusy(link, 'pi'),
    optionalStatus<ServerResult<'term.list'>>(link, 'term.list', { terminals: [] }),
    optionalStatus<Pick<ServerResult<'run.list'>, 'runs'>>(link, 'run.list', { runs: [] }),
    optionalStatus<ServerResult<'schedule.list'>>(link, 'schedule.list', []),
  ])
  return !codex && !claude && !pi &&
    terminals.every((terminal) => terminal.alive === false) &&
    runs.every((run) => typeof run.endedAt === 'number') && schedules.every((schedule) => !schedule.activeRun)
}

function waitToRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(wake, UPGRADE_CHECK_MS)
    timer.unref()
    function wake() {
      clearTimeout(timer)
      signal.removeEventListener('abort', wake)
      resolve()
    }
    signal.addEventListener('abort', wake, { once: true })
  })
}

export async function upgradeWhenIdle(
  link: TargetLink, retryUpgrade: NonNullable<TargetLink['retryUpgrade']>, signal: AbortSignal,
): Promise<void> {
  let legacy = false
  while (!signal.aborted) {
    let idle = false
    try {
      if (legacy) idle = await legacyIsIdle(link)
      else {
        await link.request('server.awaitIdle', undefined, IDLE_WAIT_MS)
        idle = true
      }
    } catch (error) {
      if (!legacy && error instanceof ServerClientError && error.code === 'method') {
        legacy = true
        continue
      }
      // 长请求到期就续挂，避免服务器空闲后还要再等一个周期。
      if (!legacy && error instanceof ServerClientError && error.code === 'timeout') continue
    }
    // 替换前仍由目标机校验，避免通知后新任务开始。
    if (idle && !signal.aborted && await retryUpgrade(signal).catch(() => false)) return
    await waitToRetry(signal)
  }
}
