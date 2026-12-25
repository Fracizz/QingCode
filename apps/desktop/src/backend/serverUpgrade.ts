import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'
import type { AgentKind, ServerResult } from '@qn/protocol'
import { runtimeFile, runtimeForPlatform } from './sshRuntimeAssets'
import { ServerClientError } from './serverClient'
import type { TargetLink } from './types'

const compress = promisify(brotliCompress)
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

/** Hub ALPN 和普通 TLS 共用这条已经鉴权的连接。目标能自行下载时只传签名清单。 */
export async function offerServerUpdate(
  link: TargetLink, resources: string, expected: string, connected: () => boolean, userData?: string,
): Promise<'queued' | 'unavailable' | 'current' | 'cooldown' | 'incompatible'> {
  const dir = join(resources, 'server')
  const manifest = await readFile(join(dir, 'qn-server-update.json'), 'utf8').catch(() => null)
  if (!manifest || !connected()) return 'unavailable'
  const info = JSON.parse(JSON.parse(manifest).payload)
  if (info.runtimeVersion !== expected) return 'unavailable'
  const offer = (params: object = {}) =>
    link.request('server.update', { manifest, ...params }, 90_000) as Promise<ServerResult<'server.update'>>
  let result = await offer()
  if (result.status === 'runtime' && connected()) {
    // 升级包提高最低 Node 版本且目标机离线时，按帧中转本地已校验的固定版本。
    if (!userData || info.minNode <= 18 || result.offset !== 0) return 'incompatible'
    const asset = await runtimeForPlatform(resources, result.platform)
    if (!asset || asset.sha256 !== result.sha256 || !asset.archiveSha256) return 'incompatible'
    const file = await runtimeFile(asset, userData, () => {})
    const gzip = file.endsWith('.gz') && !file.endsWith('.tar.gz')
    let offset = 0
    const { size } = await stat(file)
    for await (const bytes of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
      if (!connected()) return 'unavailable'
      if (result.status !== 'runtime' || result.offset !== offset) break
      const last = offset + bytes.length === size
      result = await offer({ runtime: { data: bytes.toString('base64'), offset, last, gzip } })
      offset += bytes.length
    }
  }
  if (result.status === 'relay' && connected()) {
    const bytes = await readFile(join(dir, 'qn-server.cjs'))
    if (createHash('sha256').update(bytes).digest('hex') !== info.sha256) throw new Error('本地 server 包校验失败，已取消部署')
    const compressed = await compress(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
    if (!connected()) return 'unavailable'
    result = await offer({ archive: compressed.toString('base64') })
  }
  const { status } = result
  if (status === 'runtime') return 'incompatible'
  if (status === 'busy') throw new Error('Server 正在准备其他更新')
  if (status === 'disabled' || status === 'relay') return 'unavailable'
  return status
}
