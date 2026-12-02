import { randomUUID } from 'node:crypto'
import os from 'node:os'
import type { AccountInfo, Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { asRecord, finite } from '../agentV2'

const USAGE_TIMEOUT_MS = 20_000
const USAGE_COMMAND = 'usage'
export const CLAUDE_USAGE_PROBE_MIN_INTERVAL_MS = 15 * 60_000

type Window = { usedPercent: number; resetsAt: number | null; windowDurationMins: number }
export type ClaudeUsageWindows = { primary: Window | null; secondary: Window | null }

export interface UsageQuery extends AsyncIterable<unknown> {
  close(): void
  accountInfo?(): Promise<AccountInfo>
  supportedCommands?(): Promise<unknown[]>
}

export type UsageQueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => UsageQuery

function parseLimit(value: unknown, windowDurationMins: number): Window | null {
  const row = asRecord(value)
  const usedPercent = finite(row?.percent)
  if (usedPercent === null || usedPercent < 0 || usedPercent > 100) return null
  // CLI 可能给出真实的使用率，但尚未提供重置时间。
  if (row?.resets_at === null) return { usedPercent, resetsAt: null, windowDurationMins }
  const resetsAt = typeof row?.resets_at === 'string' ? Date.parse(row.resets_at) / 1000 : NaN
  if (!Number.isFinite(resetsAt) || resetsAt <= 0) return null
  return { usedPercent, resetsAt, windowDurationMins }
}

/** 只取官方 `/usage` 结构化结果里的会话窗口与全模型周窗口，按服务端的 kind 分类。 */
export function usageReportWindows(report: unknown): ClaudeUsageWindows | null {
  const limits = asRecord(asRecord(report)?.rate_limits)?.limits
  if (!Array.isArray(limits)) return null
  const find = (kind: string, minutes: number) =>
    parseLimit(limits.find((row) => asRecord(row)?.kind === kind && !asRecord(row)?.scope), minutes)
  const windows = {
    primary: find('session', 300) ?? find('five_hour', 300),
    secondary: find('weekly_all', 10_080) ?? find('seven_day', 10_080),
  }
  return windows.primary || windows.secondary ? windows : null
}

/** 只接受 CLI 本地执行的 `/usage`：零轮次、未调用模型，才认为结果可信。 */
export function usageFromMessages(messages: unknown[]): ClaudeUsageWindows | null {
  const result = messages.map(asRecord).find((message) => message?.type === 'result')
  if (result?.local_command !== USAGE_COMMAND || result.num_turns !== 0) return null
  for (const message of messages) {
    const record = asRecord(message)
    if (record?.type !== 'assistant' || !record.usage_report) continue
    const windows = usageReportWindows(record.usage_report)
    if (windows) return windows
  }
  return null
}

function hasUsageCommand(commands: unknown[]): boolean {
  return commands.some((command) => asRecord(command)?.name === USAGE_COMMAND)
}

/** 订阅登录时 CLI 报告 apiKeySource 为空或 'none'，且带有订阅类型。 */
export function isSubscription(account: AccountInfo | undefined): boolean {
  if (!account?.subscriptionType) return false
  if (account.apiKeySource && account.apiKeySource !== 'none') return false
  return !account.apiProvider || account.apiProvider === 'firstParty'
}

/**
 * 用官方 Agent SDK 运行 CLI 本地命令 `/usage` 读取订阅额度，不调用模型、不消耗额度。
 * 认证优先级由 CLI 按现有环境决定。先确认 CLI 支持命令且使用订阅登录，再发送命令。
 */
export async function readClaudeUsage(
  query: UsageQueryFactory,
  options: { executable: string; env: Record<string, string> },
): Promise<ClaudeUsageWindows | null> {
  const sessionId = randomUUID()
  // 输入在检查通过前保持为空；检查未通过时以 null 结束输入流。
  let send: (message: SDKUserMessage | null) => void = () => {}
  const input = new Promise<SDKUserMessage | null>((resolve) => { send = resolve })
  const prompt: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      const message = await input
      if (message) yield message
    },
  }
  const run = query({
    prompt,
    options: {
      cwd: os.tmpdir(),
      pathToClaudeCodeExecutable: options.executable,
      env: options.env,
      sessionId,
      persistSession: false,
      maxTurns: 1,
      // 不加载用户、项目设置与 MCP，避免为一次额度读取触发 hooks 或连接外部服务。
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      stderr: () => {},
    },
  })
  const timer = setTimeout(() => run.close(), USAGE_TIMEOUT_MS)
  timer.unref()
  try {
    const commands = await run.supportedCommands?.()
    if (!commands || !hasUsageCommand(commands) || !isSubscription(await run.accountInfo?.())) return null
    send({
      type: 'user',
      message: { role: 'user', content: `/${USAGE_COMMAND}` },
      parent_tool_use_id: null,
      session_id: sessionId,
    } as unknown as SDKUserMessage)
    const messages: unknown[] = []
    for await (const message of run) {
      messages.push(message)
      if (asRecord(message)?.type === 'result') break
    }
    return usageFromMessages(messages)
  } finally {
    clearTimeout(timer)
    send(null)
    run.close()
  }
}
