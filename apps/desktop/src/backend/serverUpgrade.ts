import { ServerClientError } from './serverClient'
import type { TargetLink } from './types'

const IDLE_WAIT_MS = 60 * 60_000
const UPGRADE_RETRY_MS = 60_000
const LEGACY_PROBE_TIMEOUT_MS = 3_000

async function legacyMayBeIdle(link: TargetLink): Promise<boolean> {
  const statuses = await Promise.all(['codex', 'claude', 'pi'].map(async (agent) =>
    await link.request('codex.status', { agent }, LEGACY_PROBE_TIMEOUT_MS).catch(() => null) as { activeTurns?: number } | null,
  ))
  if (statuses.some((status) => (status?.activeTurns ?? 0) > 0)) return false
  const terms = await link.request('term.list', undefined, LEGACY_PROBE_TIMEOUT_MS).catch(() => null) as
    { terminals?: Array<{ alive?: boolean }> } | null
  return !Array.isArray(terms?.terminals) || !terms.terminals.some((term) => term?.alive)
}

function waitToRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(wake, UPGRADE_RETRY_MS)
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
    if (legacy) {
      await waitToRetry(signal)
      if (signal.aborted || !(await legacyMayBeIdle(link))) continue
    } else {
      try {
        await link.request('server.awaitIdle', undefined, IDLE_WAIT_MS)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ServerClientError && error.code === 'method') legacy = true
        else await waitToRetry(signal)
        continue
      }
    }
    if (signal.aborted) return
    // 空闲通知可能与新任务交错，仍由 ensure --replace 在目标机校验后决定。
    if (await retryUpgrade(signal).catch(() => false)) return
    if (!legacy) await waitToRetry(signal)
  }
}
