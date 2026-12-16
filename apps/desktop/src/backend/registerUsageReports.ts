import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MAX_USAGE_REPORT_BYTES, parseCcusageDaily, parseCcusageReport, parseImportedUsageReports, USAGE_REPORT_AGENTS,
  type AgentKind, type CcusageReport, type ImportedUsageReports, type UsageReports,
} from '@qn/codex-client'
import { isAgentKind } from '@qn/protocol'
import type { Target } from '../shared/backendApi'
import { writeFileAtomically } from './fileMutation'
import { RouterError, type BackendRouter } from './router'
import { readAppSettings } from './settings/settingsStore'
import { readTargets, withTargetMutation } from './targetStore'

function reportFile(userData: string, targetId: string): string {
  const name = createHash('sha256').update(targetId).digest('hex')
  return join(userData, 'usage-reports', `${name}.json`)
}

function requireTarget(targets: readonly Target[], targetId: unknown): asserts targetId is string {
  if (typeof targetId !== 'string' || !targets.some(({ id }) => id === targetId)) {
    throw new RouterError('not_found', '目标不存在')
  }
}

async function readReports(file: string): Promise<ImportedUsageReports> {
  try {
    return parseImportedUsageReports(JSON.parse(await readFile(file, 'utf8')) as unknown)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new RouterError('usage_report_read', '无法读取已导入的用量报表')
  }
}

export function readImportedUsageReports(userData: string, targetId: string): Promise<ImportedUsageReports> {
  return readReports(reportFile(userData, targetId))
}

/** 调用方须持有 withTargetMutation，与界面里的导入和移除串行。 */
export function writeImportedUsageReports(userData: string, targetId: string, reports: ImportedUsageReports): Promise<void> {
  return writeFileAtomically(reportFile(userData, targetId), JSON.stringify(reports))
}

export function clearImportedUsageReports(userData: string, targetId: string): Promise<void> {
  return rm(reportFile(userData, targetId), { force: true })
}

type ReadCcusage = (targetId: string, agent: AgentKind, configDir: string | undefined, refresh: boolean, timeZone?: string) => Promise<unknown>

export function registerUsageReportMethods(
  router: BackendRouter,
  userData: string,
  readCcusage?: ReadCcusage,
  readCcusageStatus?: (targetId: string) => Promise<unknown>,
): void {
  async function liveReport(targetId: string, agent: AgentKind, configDir: string | null | undefined, refresh: boolean, timeZone?: string): Promise<CcusageReport | null> {
    try {
      return parseCcusageReport(await readCcusage?.(targetId, agent, configDir ?? undefined, refresh, timeZone))
    } catch {
      // 目标未连接、没有工具或服务版本较旧时，继续使用手动报表。
      return null
    }
  }

  router.register('usageReports.list', async (params) => {
    const { targetId, agent } = params ?? {}
    requireTarget(await readTargets(userData), targetId)
    if (agent !== undefined && !isAgentKind(agent)) throw new RouterError('invalid_params', '未知 Agent')
    const saved = await readReports(reportFile(userData, targetId))
    const reports: UsageReports = agent ? {} : saved
    if (agent && saved[agent]) reports[agent] = saved[agent]
    if (params?.preferLive !== true || !readCcusage) return reports
    const { agents } = await readAppSettings(userData)
    const preferences = agents[targetId]
    const enabled = (agent ? [agent] : USAGE_REPORT_AGENTS).filter((kind) => preferences?.[kind]?.enabled !== false)
    const live = await Promise.all(enabled.map(async (agent) => {
      const report = await liveReport(targetId, agent, preferences?.[agent]?.configDir, params.refresh === true, params.timeZone)
      if (report) reports[agent] = report
      return report
    }))
    // 空报表或读取失败不足以判定缺少工具，借用插件状态确认。
    if (!live.some(Boolean) && enabled.some((agent) => agent !== 'codex')) {
      const status = await readCcusageStatus?.(targetId).catch(() => undefined)
      if (status && typeof status === 'object' && 'source' in status && status.source === 'missing') reports.ccusageMissing = true
    }
    return reports
  })

  router.register('usageReports.read', async (params) => {
    const { targetId, agent } = params ?? {}
    requireTarget(await readTargets(userData), targetId)
    if (!isAgentKind(agent)) throw new RouterError('invalid_params', '未知 Agent')
    const { agents } = await readAppSettings(userData)
    return liveReport(targetId, agent, agents[targetId]?.[agent]?.configDir, params?.refresh === true, params?.timeZone)
  })

  router.register('usageReports.import', (params) => {
    const { targetId, agent, text } = params ?? {}
    if (!isAgentKind(agent) || typeof text !== 'string' || Buffer.byteLength(text) > MAX_USAGE_REPORT_BYTES) {
      throw new RouterError('invalid_params', '请选择不超过 4 MB 的 ccusage JSON 报表')
    }
    let daily
    try {
      daily = parseCcusageDaily(JSON.parse(text.replace(/^\uFEFF/, '')) as unknown)
    } catch {
      // JSON 不合法时使用统一错误，避免把文件内容带入错误消息。
    }
    if (!daily) throw new RouterError('invalid_params', '请选择单个 Agent 的 ccusage 逐日 JSON 报表')
    const report = { importedAt: Date.now(), daily }
    return withTargetMutation(userData, async (targets) => {
      requireTarget(targets, targetId)
      const file = reportFile(userData, targetId)
      const reports = await readReports(file)
      await writeFileAtomically(file, JSON.stringify({ ...reports, [agent]: report }))
      return report
    })
  })

  router.register('usageReports.remove', (params) => withTargetMutation(userData, async (targets) => {
    const { targetId, agent } = params ?? {}
    requireTarget(targets, targetId)
    if (!isAgentKind(agent)) throw new RouterError('invalid_params', '未知 Agent')
    const file = reportFile(userData, targetId)
    const reports = await readReports(file)
    if (!reports[agent]) return
    delete reports[agent]
    if (Object.keys(reports).length === 0) await clearImportedUsageReports(userData, targetId)
    else await writeFileAtomically(file, JSON.stringify(reports))
  }))
}
