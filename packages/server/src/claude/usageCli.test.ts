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

  it('只认订阅登录', () => {
    expect(isSubscription({ subscriptionType: 'max', apiKeySource: 'none', apiProvider: 'firstParty' })).toBe(true)
    expect(isSubscription({ subscriptionType: 'max' })).toBe(true)
    expect(isSubscription({ apiKeySource: 'ANTHROPIC_API_KEY' })).toBe(false)
    expect(isSubscription({ subscriptionType: 'max', apiProvider: 'bedrock' })).toBe(false)
  })

  function fakeQuery(account: object, commands: object[], messages: unknown[]) {
    const sent: unknown[] = []
    const close = vi.fn()
    const factory = vi.fn((params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): UsageQuery => ({
      close,
      accountInfo: async () => account,
      supportedCommands: async () => commands,
      async *[Symbol.asyncIterator]() {
        for await (const message of params.prompt) {
          sent.push(message)
          yield* messages
        }
      },
    }))
    return { factory, sent, close }
  }

  it('去掉 API key 后发送 /usage 并解析结果', async () => {
    const { factory, sent, close } = fakeQuery({ subscriptionType: 'max', apiKeySource: 'none' }, [{ name: 'usage' }], [assistant, result])
    const windows = await readClaudeUsage(factory, { executable: 'claude', env: { ANTHROPIC_API_KEY: 'k', PATH: '/bin' } })
    expect(windows?.primary?.usedPercent).toBe(27)
    const options = factory.mock.calls[0]![0].options
    expect(options.env).toEqual({ PATH: '/bin' })
    expect(options).toMatchObject({ persistSession: false, maxTurns: 1, settingSources: [], strictMcpConfig: true })
    expect(sent).toMatchObject([{ type: 'user', message: { content: '/usage' } }])
    expect(close).toHaveBeenCalled()
  })

  it('不是订阅登录或没有 /usage 命令时不发送任何输入', async () => {
    for (const [account, commands] of [
      [{ apiKeySource: 'ANTHROPIC_API_KEY' }, [{ name: 'usage' }]],
      [{ subscriptionType: 'max' }, [{ name: 'compact' }]],
    ] as const) {
      const { factory, sent, close } = fakeQuery(account, [...commands], [assistant, result])
      expect(await readClaudeUsage(factory, { executable: 'claude', env: {} })).toBeNull()
      expect(sent).toEqual([])
      expect(close).toHaveBeenCalled()
    }
  })
})
