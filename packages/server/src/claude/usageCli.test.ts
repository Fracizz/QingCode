import { describe, expect, it, vi } from 'vitest'
import { isSubscription, readClaudeUsage, usageFromMessages, usageReportWindows, type UsageQuery } from './usageCli'

const report = {
  session: { total_cost_usd: 0 },
  rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 27, resets_at: '2026-11-30T22:00:00-08:00', scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 93, resets_at: '2026-11-30T18:00:00-08:00', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: '2026-11-30T18:00:00-08:00', scope: { model: { display_name: 'Fable' } } },
    ],
  },
}
const assistant = { type: 'assistant', usage_report: report }
const result = { type: 'result', subtype: 'success', local_command: 'usage', num_turns: 0 }

describe('Claude CLI /usage 额度', () => {
  it('按 kind 取会话窗口与全模型周窗口', () => {
    expect(usageReportWindows(report)).toEqual({
      primary: { usedPercent: 27, resetsAt: Date.parse('2026-11-30T22:00:00-08:00') / 1000, windowDurationMins: 300 },
      secondary: { usedPercent: 93, resetsAt: Date.parse('2026-11-30T18:00:00-08:00') / 1000, windowDurationMins: 10_080 },
    })
    expect(usageReportWindows({ rate_limits: null })).toBeNull()
    expect(usageReportWindows({ rate_limits: { limits: [{ kind: 'session', percent: 120, resets_at: 'x' }] } })).toBeNull()
  })

  it('只接受零轮次的本地命令结果', () => {
    expect(usageFromMessages([assistant, result])?.secondary?.usedPercent).toBe(93)
    expect(usageFromMessages([assistant, { ...result, num_turns: 1 }])).toBeNull()
    expect(usageFromMessages([assistant, { ...result, local_command: undefined }])).toBeNull()
  })

  it('兼容结构化报告中的旧窗口名，仍跳过有明确范围的额度', () => {
    const resets_at = '2026-11-30T22:00:00-08:00'
    const limits = [
      { kind: 'five_hour', percent: 99, resets_at, scope: { model: { display_name: 'Opus' } } },
      { kind: 'five_hour', percent: 0, resets_at: null },
      { kind: 'seven_day', percent: 3, resets_at },
    ]
    expect(usageReportWindows({ rate_limits: { limits } })).toEqual({
      primary: { usedPercent: 0, resetsAt: null, windowDurationMins: 300 },
      secondary: { usedPercent: 3, resetsAt: Date.parse(resets_at) / 1000, windowDurationMins: 10_080 },
    })
  })

  it('保留已明确上报的 0%，允许重置时间未知', () => {
    const session = { kind: 'session', percent: 0, resets_at: null }
    expect(usageReportWindows({ rate_limits: { limits: [session] } })).toEqual({
      primary: { usedPercent: 0, resetsAt: null, windowDurationMins: 300 }, secondary: null,
    })
    expect(usageReportWindows({ rate_limits: { limits: [{ ...session, percent: null }] } })).toBeNull()
  })

  it('只认订阅登录', () => {
    expect(isSubscription({ subscriptionType: 'max', apiKeySource: 'none', apiProvider: 'firstParty' })).toBe(true)
    expect(isSubscription({ subscriptionType: 'max' })).toBe(true)
    expect(isSubscription({ apiKeySource: 'ANTHROPIC_API_KEY' })).toBe(false)
    expect(isSubscription({ subscriptionType: 'max', apiProvider: 'bedrock' })).toBe(false)
  })

  function fakeQuery(account: object, commands: object[], messages: unknown[]) {
    const sent: unknown[] = []
    const close = vi.fn()
    const accountInfo = vi.fn(async () => account)
    const factory = vi.fn((params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): UsageQuery => ({
      close,
      accountInfo,
      supportedCommands: async () => commands,
      async *[Symbol.asyncIterator]() {
        for await (const message of params.prompt) {
          sent.push(message)
          yield* messages
        }
      },
    }))
    return { factory, sent, close, accountInfo }
  }

  it('订阅会话发送 /usage 并解析结果', async () => {
    const { factory, sent, close } = fakeQuery({ subscriptionType: 'max', apiKeySource: 'none' }, [{ name: 'usage' }], [assistant, result])
    const windows = await readClaudeUsage(factory, { executable: 'claude', env: { PATH: '/bin' } })
    expect(windows?.primary?.usedPercent).toBe(27)
    const options = factory.mock.calls[0]![0].options
    expect(options.env).toEqual({ PATH: '/bin' })
    expect(options).toMatchObject({ persistSession: false, maxTurns: 1, settingSources: [], strictMcpConfig: true })
    expect(sent).toMatchObject([{ type: 'user', message: { content: '/usage' } }])
    expect(close).toHaveBeenCalled()
  })

  it('CLI 选择 API key 时保留其认证环境且不发送 /usage', async () => {
    const { factory, sent, close } = fakeQuery(
      { subscriptionType: 'max', apiKeySource: 'ANTHROPIC_API_KEY' }, [{ name: 'usage' }], [assistant, result],
    )
    const env = { ANTHROPIC_API_KEY: 'test-key', PATH: '/bin' }
    expect(await readClaudeUsage(factory, { executable: 'claude', env })).toBeNull()
    expect(factory.mock.calls[0]?.[0].options.env).toEqual(env)
    expect(sent).toEqual([])
    expect(close).toHaveBeenCalled()
  })

  it('旧 CLI 没有 /usage 命令时不检查账号或发送输入', async () => {
    const { factory, sent, close, accountInfo } = fakeQuery({ subscriptionType: 'max' }, [{ name: 'compact' }], [assistant, result])
    expect(await readClaudeUsage(factory, { executable: 'claude', env: {} })).toBeNull()
    expect(accountInfo).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(close).toHaveBeenCalled()
  })
})
