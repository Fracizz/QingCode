import type { AgentKind } from './messages'

export const MAX_USAGE_REPORT_BYTES = 4 * 1024 * 1024
export const USAGE_REPORT_AGENTS = ['codex', 'claude', 'pi'] as const satisfies readonly AgentKind[]

export type ImportedUsageDay = {
  date: string
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

export type ImportedUsageReport = { importedAt: number; daily: ImportedUsageDay[] }
export type ImportedUsageReports = Partial<Record<AgentKind, ImportedUsageReport>>
export type CcusageReport = { source: 'ccusage'; readAt: number; daily: ImportedUsageDay[]; timeZone?: string }
export type UsageReport = ImportedUsageReport | CcusageReport
export type UsageReports = Partial<Record<AgentKind, UsageReport>> & { ccusageMissing?: true }

const tokenFields = ['totalTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'] as const

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function dateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function parseUsageTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 100 || !/^[a-z][a-z\d/_+-]*$/i.test(value)) return undefined
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

/** 读取单个 Agent 的逐日报表，只保留日期和真实 token 计数。 */
export function parseCcusageDaily(value: unknown): ImportedUsageDay[] | null {
  const rows = record(value)?.daily
  if (!Array.isArray(rows)) return null
  const days = new Map<string, ImportedUsageDay>()
  const totals = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  for (const value of rows) {
    const row = record(value)
    if (!row || !dateKey(row.date) || days.has(row.date) ||
      'agent' in row || 'period' in row || !tokenFields.every((field) => tokenCount(row[field]))) return null
    const { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = row as ImportedUsageDay
    const day = { date: row.date, totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
    for (const field of tokenFields) {
      totals[field] += day[field]
      if (!Number.isSafeInteger(totals[field])) return null
    }
    days.set(row.date, day)
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export function parseImportedUsageReports(value: unknown): ImportedUsageReports {
  const source = record(value)
  const reports: ImportedUsageReports = {}
  for (const agent of USAGE_REPORT_AGENTS) {
    const report = record(source?.[agent])
    if (!report || !tokenCount(report.importedAt) || report.importedAt > 8.64e15) continue
    const daily = parseCcusageDaily(report)
    if (daily) reports[agent] = { importedAt: report.importedAt, daily }
  }
  return reports
}

export function parseCcusageReport(value: unknown): CcusageReport | null {
  const report = record(value)
  if (!report || report.source !== 'ccusage' || !tokenCount(report.readAt) || report.readAt > 8.64e15) return null
  const daily = parseCcusageDaily(report)
  const timeZone = parseUsageTimeZone(report.timeZone)
  return daily ? { source: 'ccusage', readAt: report.readAt, daily, ...(timeZone ? { timeZone } : {}) } : null
}

export function parseUsageReports(value: unknown): UsageReports {
  const reports: UsageReports = parseImportedUsageReports(value)
  const source = record(value)
  if (source?.ccusageMissing === true) reports.ccusageMissing = true
  for (const agent of USAGE_REPORT_AGENTS) {
    const report = parseCcusageReport(source?.[agent])
    if (report) reports[agent] = report
  }
  return reports
}
