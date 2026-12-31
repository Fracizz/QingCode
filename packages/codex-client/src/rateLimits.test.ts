import { describe, expect, it } from 'vitest'
import type { RateLimitSnapshot, RateLimitWindow } from './codex-types'
import {
  accountReadErrorText,
  applyRateLimitsUpdate,
  claudeHasWindows,
  claudeQuotaBlocked,
  claudeQuotaResetAt,
  claudeQuotaSource,
  claudeQuotaSummary,
  codexQuotaBlocked,
  codexQuotaResetDue,
  compactText,
  remainingWindowParts,
  emptySnapshot,
  formatReset,
  formatResetShort,
  mergeSnapshot,
  cachedQuotaReadAt,
  nextQuotaReading,
  parseQuotaReadings,
  pickAccount,
  pickClaudeSnapshot,
  pickSnapshot,
  quotaForecastText,
  quotaPace,
  remainingQuotaPercent,
  severity,
  severityForPercent,
  tightestPercent,
  windowLabel,
  windowShortLabel,
} from './rateLimits'

function makeWindow(usedPercent: number, extra: Partial<RateLimitWindow> = {}): RateLimitWindow {
  return { usedPercent, windowDurationMins: null, resetsAt: null, ...extra }
}

function snap(partial: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot {
  return { ...emptySnapshot(), ...partial }
}

it('Codex 只有明确已经重置的限额可以用新读数确认', () => {
  const now = 2_000_000
  const reached = snap({
    rateLimitReachedType: 'rate_limit_reached',
    primary: makeWindow(100, { resetsAt: now / 1000 }),
    secondary: makeWindow(12, { resetsAt: now / 1000 + 100 }),
  })
  expect(codexQuotaResetDue(reached, now - 1)).toBe(false)
  expect(codexQuotaResetDue(reached, now)).toBe(true)
  expect(codexQuotaBlocked(reached, now)).toBe(false)
  expect(codexQuotaBlocked({ ...reached, secondary: makeWindow(100, { resetsAt: now / 1000 + 100 }) }, now)).toBe(true)
  expect(codexQuotaBlocked({ ...reached, spendControlReached: true }, now)).toBe(true)
  expect(codexQuotaBlocked({ ...reached, rateLimitReachedType: 'workspace_owner_credits_depleted' }, now)).toBe(true)
})

function response(snapshot: RateLimitSnapshot) {
  return {
    ordinaryUsageAllowed: true,
    rateLimits: snapshot,
    rateLimitsByLimitId: null,
    rateLimitResetCredits: null,
    accountId: null,
    rateLimitUpsell: null,
  }
}

describe('pickSnapshot', () => {
  it('优先取 rateLimitsByLimitId.codex', () => {
    const codex = snap({ limitId: 'codex', primary: makeWindow(32) })
    const legacy = snap({ limitId: 'legacy', primary: makeWindow(99) })
    const picked = pickSnapshot({ ...response(legacy), rateLimitsByLimitId: { codex, other: legacy } })
    expect(picked?.limitId).toBe('codex')
    expect(picked?.primary?.usedPercent).toBe(32)
  })

  it('codex 桶缺失或为 null 时回退到单桶视图', () => {
    const fallback = snap({ primary: makeWindow(12, { windowDurationMins: 10080 }) })
    expect(pickSnapshot(response(fallback))?.primary?.usedPercent).toBe(12)
    expect(
      pickSnapshot({ ...response(fallback), rateLimitsByLimitId: { codex: null } })?.primary
        ?.usedPercent,
    ).toBe(12)
  })

  it('接受裸 snapshot 并补全缺省字段', () => {
    expect(pickSnapshot({ primary: { usedPercent: 7 } })).toEqual(
      snap({ primary: makeWindow(7) }),
    )
  })

  it('空输入返回 null', () => {
    expect(pickSnapshot(null)).toBeNull()
    expect(pickSnapshot(undefined)).toBeNull()
    expect(pickSnapshot({})).toBeNull()
    expect(pickSnapshot('bad')).toBeNull()
  })
})

describe('mergeSnapshot', () => {
  const base = snap({
    limitId: 'codex',
    planType: 'plus',
    primary: makeWindow(30, { windowDurationMins: 300, resetsAt: 1_800_000_000 }),
    secondary: makeWindow(10, { windowDurationMins: 10080, resetsAt: 1_800_086_400 }),
    spendControlReached: true,
  })

  it('只覆盖非 null 字段，null 不清除已读到的值', () => {
    const merged = mergeSnapshot(base, {
      limitId: null,
      planType: null,
      primary: { usedPercent: 96, windowDurationMins: null, resetsAt: null },
      rateLimitReachedType: 'rate_limit_reached',
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
    })
    expect(merged?.limitId).toBe('codex')
    expect(merged?.planType).toBe('plus')
    expect(merged?.primary).toEqual({
      usedPercent: 96,
      windowDurationMins: 300,
      resetsAt: 1_800_000_000,
    })
    expect(merged?.secondary).toEqual(base.secondary)
    expect(merged?.rateLimitReachedType).toBe('rate_limit_reached')
    expect(merged?.credits).toEqual({ hasCredits: true, unlimited: false, balance: '12.50' })
    expect(base.primary?.usedPercent).toBe(30)
    expect(base.planType).toBe('plus')
  })

  it('false 也是有效值，会覆盖 true', () => {
    expect(mergeSnapshot(base, { spendControlReached: false })?.spendControlReached).toBe(false)
  })

  it('无旧快照时用缺省字段构造，且不修改输入', () => {
    const sparse = { primary: { usedPercent: 50 }, rateLimitReachedType: null }
    expect(mergeSnapshot(null, sparse)).toEqual(snap({ primary: makeWindow(50) }))
    expect(sparse).toEqual({ primary: { usedPercent: 50 }, rateLimitReachedType: null })
    expect(mergeSnapshot(base, null)).toBe(base)
    expect(mergeSnapshot(base, undefined)).toBe(base)
  })

  it('稀疏窗口缺少 usedPercent 时沿用旧窗口', () => {
    expect(mergeSnapshot(base, { primary: { resetsAt: 1_900_000_000 } })?.primary).toEqual({
      usedPercent: 30,
      windowDurationMins: 300,
      resetsAt: 1_900_000_000,
    })
    expect(mergeSnapshot(null, { primary: { windowDurationMins: 300 } })?.primary).toBeNull()
  })

  it('applyRateLimitsUpdate 只处理指定通知', () => {
    const updated = applyRateLimitsUpdate(base, {
      method: 'account/rateLimits/updated',
      params: { rateLimits: { primary: { usedPercent: 81 } } },
    })
    expect(updated?.primary?.usedPercent).toBe(81)
    expect(updated?.primary?.resetsAt).toBe(base.primary?.resetsAt)
    expect(applyRateLimitsUpdate(base, { method: 'turn/completed', params: {} })).toBe(base)
    expect(
      applyRateLimitsUpdate(base, {
        method: 'account/rateLimits/updated',
        rateLimits: { secondary: { usedPercent: 95 } },
      })?.secondary?.usedPercent,
    ).toBe(95)
  })
})

it('Claude 通知与读取使用同一份时间，拒绝事件可以只带重置时间', () => {
  const observedAt = 1_800_000_000_000
  const rejectionResetsAt = 1_800_000_120
  const rateLimits = { observedAt, rejectionResetsAt, rateLimitReachedType: 'rate_limit_reached' }
  const pushed = pickClaudeSnapshot({ method: 'account/rateLimits/updated', params: { rateLimits } })
  expect(pickClaudeSnapshot({ rateLimits })).toEqual(pushed)
  expect(pushed?.observedAt).toBe(observedAt)
  expect(claudeQuotaResetAt(pushed)).toBe(rejectionResetsAt)
  expect(claudeQuotaBlocked(pushed, observedAt)).toBe(true)
  expect(claudeQuotaBlocked(pushed, rejectionResetsAt * 1000)).toBe(false)
  expect(pickClaudeSnapshot({ rateLimits: { primary: makeWindow(0) } })?.observedAt).toBeUndefined()
})

describe('windowLabel / windowShortLabel', () => {
  it('固定窗口名与其他时长', () => {
    expect(windowLabel(300)).toBe('5 小时')
    expect(windowLabel(10080)).toBe('每周')
    expect(windowLabel(1440)).toBe('1 天')
    expect(windowLabel(90)).toBe('1.5 小时')
    expect(windowLabel(45)).toBe('45 分钟')
    expect(windowLabel(null)).toBe('未知窗口')
    expect(windowLabel(0)).toBe('未知窗口')
  })

  it('短名用于徽标', () => {
    expect(windowShortLabel(300)).toBe('5h')
    expect(windowShortLabel(10080)).toBe('周')
    expect(windowShortLabel(2880)).toBe('2d')
    expect(windowShortLabel(90)).toBe('1.5h')
    expect(windowShortLabel(null, '5h')).toBe('5h')
  })
})

describe('severity / tightestPercent / compactText', () => {
  it('80% 与 95% 阈值', () => {
    expect(severityForPercent(79)).toBe('ok')
    expect(severityForPercent(80)).toBe('warn')
    expect(severityForPercent(94)).toBe('warn')
    expect(severityForPercent(95)).toBe('danger')
    expect(severityForPercent(null)).toBe('ok')
  })

  it('按最紧张的窗口与后端限额状态判定', () => {
    expect(severity(snap({ primary: makeWindow(12), secondary: makeWindow(81) }))).toBe('warn')
    expect(severity(snap({ primary: makeWindow(12), secondary: makeWindow(96) }))).toBe('danger')
    expect(severity(snap({ primary: makeWindow(1), rateLimitReachedType: 'rate_limit_reached' }))).toBe(
      'danger',
    )
    expect(severity(snap({ primary: makeWindow(1), spendControlReached: true }))).toBe('danger')
    expect(severity(null)).toBe('ok')
  })

  it('目标列表取最大百分比', () => {
    expect(tightestPercent(snap({ primary: makeWindow(32), secondary: makeWindow(12) }))).toBe(32)
    expect(tightestPercent(snap({ primary: makeWindow(32) }))).toBe(32)
    expect(tightestPercent(snap())).toBeNull()
    expect(tightestPercent(null)).toBeNull()
  })

  it('剩余额度百分比限制在 0 到 100，保留进度条所需精度', () => {
    expect(remainingQuotaPercent(61)).toBe(39)
    expect(remainingQuotaPercent(61.5)).toBe(38.5)
    expect(remainingQuotaPercent(0)).toBe(100)
    expect(remainingQuotaPercent(100)).toBe(0)
    expect(remainingQuotaPercent(-1)).toBe(100)
    expect(remainingQuotaPercent(101)).toBe(0)
  })

  it('徽标文本与无数据回退', () => {
    expect(
      compactText(
        snap({
          primary: makeWindow(32, { windowDurationMins: 300 }),
          secondary: makeWindow(12, { windowDurationMins: 10080 }),
        }),
      ),
    ).toBe('5h 32% · 周 12%')
    expect(compactText(snap({ secondary: makeWindow(7) }))).toBe('周 7%')
    expect(compactText(snap())).toBe('暂无额度数据')
    expect(compactText(null)).toBe('暂无额度数据')
  })

  it('剩余额度徽标展示各窗口的剩余百分比', () => {
    expect(
      compactText(
        snap({ primary: makeWindow(32), secondary: makeWindow(61) }),
        'remaining',
      ),
    ).toBe('剩余 5h 68% · 周 39%')
    expect(compactText(snap({ secondary: makeWindow(100) }), 'remaining')).toBe('剩余 周 0%')
    expect(compactText(snap(), 'remaining')).toBe('暂无额度数据')
    expect(compactText(null, 'remaining')).toBe('暂无额度数据')
  })

  it('紧凑胶囊固定 5h 在前、周在后，不随剩余多少换位', () => {
    expect(remainingWindowParts(snap({
      primary: makeWindow(28, { windowDurationMins: 300 }),
      secondary: makeWindow(92, { windowDurationMins: 10080 }),
    }))).toEqual([
      { label: '5h', remaining: 72, usedPercent: 28 },
      { label: '周', remaining: 8, usedPercent: 92 },
    ])
    // 5h 更紧张时顺序也不变
    expect(remainingWindowParts(snap({ primary: makeWindow(0), secondary: makeWindow(17) })).map((part) => part.label))
      .toEqual(['5h', '周'])
    expect(remainingWindowParts(snap())).toEqual([])
    expect(remainingWindowParts(null)).toEqual([])
  })
})

describe('formatReset', () => {
  const now = new Date(2026, 0, 2, 16, 27, 0).getTime() / 1000
  const at = (day: number, hour: number, minute: number) =>
    new Date(2026, 0, day, hour, minute, 0).getTime() / 1000

  it('本地时间 + 倒计时', () => {
    expect(formatReset(at(2, 18, 40), now)).toBe('2 小时 13 分后重置（今天 18:40）')
    expect(formatReset(at(2, 18, 40), now * 1000)).toBe('2 小时 13 分后重置（今天 18:40）')
  })

  it('跨日、整小时、天与秒', () => {
    expect(formatReset(at(3, 0, 10), at(2, 23, 50))).toBe('20 分后重置（明天 00:10）')
    expect(formatReset(at(2, 19, 27), now)).toBe('3 小时后重置（今天 19:27）')
    expect(formatReset(at(4, 16, 27), now)).toBe('2 天后重置（1月4日 16:27）')
    expect(formatReset(now + 30, now)).toBe('30 秒后重置（今天 16:27）')
  })

  it('已过重置时间与非法输入', () => {
    expect(formatReset(at(2, 15, 40), now)).toBe('重置时间已过（今天 15:40）')
    expect(formatReset(null, now)).toBe('重置时间未知')
    expect(formatReset(Number.NaN, now)).toBe('重置时间未知')
    expect(formatReset(at(2, 18, 40), Number.NaN)).toBe('重置时间未知')
  })
})

describe('formatResetShort', () => {
  const at = (day: number, hour: number, minute: number) => new Date(2026, 0, day, hour, minute).getTime() / 1000
  it('一天内写倒计时，更久写日期，已过或未知时不误报', () => {
    const now = at(2, 16, 27)
    expect(formatResetShort(at(2, 18, 40), now * 1000)).toBe('2 小时 13 分后')
    expect(formatResetShort(at(3, 20, 0), now)).toBe('明天 20:00')
    expect(formatResetShort(at(6, 9, 5), now)).toBe('1月6日 09:05')
    expect(formatResetShort(at(2, 15, 40), now)).toBe('待刷新')
    expect(formatResetShort(null, now)).toBe('')
  })
})

describe('quotaPace', () => {
  const start = 1_800_000_000
  const hour = 3600
  const reset = start + 5 * hour
  const fiveHours = (usedPercent: number) => makeWindow(usedPercent, { windowDurationMins: 300, resetsAt: reset })
  const at = (hours: number) => (start + hours * hour) * 1000

  it('比较用量与时间进度，用得偏快时给出预计用完的时间', () => {
    const fast = quotaPace(fiveHours(60), at(2), at(2))!
    expect(fast).toMatchObject({ timeRemainingPercent: 60, pace: 'fast' })
    expect(fast.exhaustsAt).toBeCloseTo(start + 2 * hour + 4800)
    expect(quotaForecastText(fast, at(2))).toBe('按目前用量约 1 小时 20 分后用完')
    const slow = quotaPace(fiveHours(20), at(2), at(2))
    expect(slow).toEqual({ timeRemainingPercent: 60, pace: 'slow', exhaustsAt: null })
    expect(quotaForecastText(slow, at(2))).toBe('按目前用量可用到重置')
    expect(quotaPace(fiveHours(0), at(2), at(2))).toMatchObject({ pace: 'slow', exhaustsAt: null })
  })

  it('用量与时间接近时不给结论', () => {
    for (const used of [38, 40, 42]) {
      const pace = quotaPace(fiveHours(used), at(2), at(2))
      expect(pace?.pace).toBe('normal')
      expect(quotaForecastText(pace, at(2))).toBeNull()
    }
    expect(quotaPace(fiveHours(42), at(2), at(2))?.exhaustsAt).toBeLessThan(reset)
    expect(quotaPace(fiveHours(40), at(2), at(2))?.exhaustsAt).toBeNull()
  })

  it('按读数时刻算速度，读数过久或没有时间时不比较', () => {
    const later = quotaPace(fiveHours(60), at(2), at(2.25))!
    expect(later.timeRemainingPercent).toBeCloseTo(55)
    expect(later.exhaustsAt).toBeCloseTo(start + 2 * hour + 4800)
    expect(quotaForecastText(later, at(2.25))).toBe('按目前用量约 1 小时 5 分后用完')
    expect(quotaPace(fiveHours(60), at(2), at(2.6))).toBeNull()
    expect(quotaPace(fiveHours(60), null, at(2))).toBeNull()
    const weekly = makeWindow(30, { windowDurationMins: 10_080, resetsAt: start + 168 * hour })
    expect(quotaPace(weekly, at(60), at(61.9))).not.toBeNull()
    expect(quotaPace(weekly, at(60), at(62.1))).toBeNull()
    // 推算的用完时间已过但额度还在，说明速度变了，不再预测。
    const passed = quotaPace(fiveHours(95), at(2), at(2.2))
    expect(passed).toMatchObject({ pace: 'fast', exhaustsAt: null })
    expect(quotaForecastText(passed, at(2.2))).toBeNull()
  })

  it('窗口刚开始或额度用尽时只给时间进度', () => {
    expect(quotaPace(fiveHours(10), at(0.2), at(0.2))).toEqual({ timeRemainingPercent: 96, pace: null, exhaustsAt: null })
    expect(quotaPace(fiveHours(10), at(0.25), at(0.25))?.pace).toBe('fast')
    const used = quotaPace(fiveHours(100), at(2), at(2))
    expect(used).toEqual({ timeRemainingPercent: 60, pace: null, exhaustsAt: null })
    expect(quotaForecastText(used, at(2))).toBeNull()
  })

  it('缺字段、已重置或时间超出窗口时返回 null', () => {
    expect(quotaPace(null, at(2), at(2))).toBeNull()
    expect(quotaPace(makeWindow(20, { resetsAt: reset }), at(2), at(2))).toBeNull()
    expect(quotaPace(makeWindow(20, { windowDurationMins: 300 }), at(2), at(2))).toBeNull()
    expect(quotaPace(fiveHours(20), at(4.9), at(5))).toBeNull()
    expect(quotaPace(fiveHours(20), at(-0.5), at(-0.5))).toBeNull()
    // 两台设备的时钟差几秒时仍按完整窗口处理。
    expect(quotaPace(fiveHours(20), at(-0.01), at(-0.01))?.timeRemainingPercent).toBe(100)
  })
})

describe('pickAccount', () => {
  it('提取 ChatGPT 账号邮箱与套餐', () => {
    expect(
      pickAccount({
        account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus', workspaceName: null },
        userId: null,
        requiresOpenaiAuth: false,
      }),
    ).toEqual({
      type: 'chatgpt',
      email: 'me@example.com',
      planType: 'plus',
      workspaceName: null,
    })
  })

  it('API Key 登录与缺失账号', () => {
    expect(pickAccount({ account: { type: 'apiKey' } })?.email).toBeNull()
    expect(pickAccount({ account: null })).toBeNull()
    expect(pickAccount(null)).toBeNull()
  })
})

describe('Claude 额度窗口', () => {
  const windows = {
    primary: makeWindow(15, { windowDurationMins: 300 }),
    secondary: makeWindow(58, { windowDurationMins: 10080 }),
  }

  it('SDK unifiedWindows 与状态栏一样按窗口显示剩余额度', () => {
    const sdk = snap({ limitId: 'claude-sdk-windows', ...windows })
    expect(claudeHasWindows(sdk)).toBe(true)
    expect(claudeQuotaSummary(sdk)).toBe(claudeQuotaSummary(snap({ limitId: 'claude-statusline', ...windows })))
    expect(claudeQuotaSummary(sdk)).toContain('85%')
    expect(claudeQuotaSummary(sdk)).toContain('42%')
    expect(claudeQuotaSource(sdk)).toContain('SDK')
  })

  it('CLI /usage 订阅额度按窗口显示并注明来源', () => {
    const usage = snap({ limitId: 'claude-cli-usage', ...windows })
    expect(claudeHasWindows(usage)).toBe(true)
    expect(claudeQuotaSummary(usage)).toContain('85%')
    expect(claudeQuotaSource(usage)).toBe('来源为 Claude CLI /usage 订阅额度')
  })

  it('解析合并读数并注明来自多项官方数据', () => {
    const mixed = pickClaudeSnapshot({ rateLimits: { limitId: 'claude-cli-usage', mixedSources: true, ...windows } })
    expect(claudeQuotaSource(mixed)).toBe('综合 Claude 官方额度读数')
  })

  it('旧版单窗口事件和空快照不按窗口显示', () => {
    expect(claudeHasWindows(snap({ limitId: 'claude', primary: makeWindow(90) }))).toBe(false)
    expect(claudeHasWindows(snap({ limitId: 'claude-sdk-windows' }))).toBe(false)
  })
})

it('缓存读数按产生时间比较，Claude 未上报时间时不比较', () => {
  const snapshot = pickSnapshot({ primary: { usedPercent: 30 } })!
  expect(cachedQuotaReadAt('codex', { snapshot, updatedAt: 2 })).toBe(2)
  expect(cachedQuotaReadAt('claude', { snapshot: { ...snapshot, observedAt: 1 }, updatedAt: 2 })).toBe(1)
  expect(cachedQuotaReadAt('claude', { snapshot, updatedAt: 2 })).toBeNull()
})

it('重置卡随额度缓存，额度推送不覆盖已读到的卡，旧缓存视为没有读过', () => {
  const snapshot = pickSnapshot({ primary: { usedPercent: 30 } })!
  const resetCredits = { availableCount: 1, credits: [
    { id: 'card', title: null, description: null, expiresAt: 20, redeeming: false },
  ] }
  const read = nextQuotaReading(undefined, { snapshot, updatedAt: 1, resetCredits })!
  const pushed = nextQuotaReading(read, { snapshot, updatedAt: 2 })!
  expect(pushed).toMatchObject({ updatedAt: 2, resetCredits })
  expect(parseQuotaReadings(JSON.parse(JSON.stringify({ a: pushed }))).a?.resetCredits).toEqual(resetCredits)
  // 读取期间先收到推送时，只有重置卡更新。
  expect(nextQuotaReading(pushed, { resetCredits: null })).toMatchObject({ updatedAt: 2, resetCredits: null })
  expect(nextQuotaReading(pushed, {})).toBeNull()
  expect(parseQuotaReadings({ a: { snapshot, updatedAt: 1 } }).a).not.toHaveProperty('resetCredits')
})

it('distinguishes Codex subscription and usage sign-in prompts from model authentication', () => {
  expect(accountReadErrorText('codex account authentication required to read rate limits'))
    .toBe('登录 Codex 账户后可查看订阅额度。')
  expect(accountReadErrorText('Codex account authentication required to read token usage.'))
    .toBe('登录 Codex 账户后可查看总用量。')
  expect(accountReadErrorText('quota unavailable')).toBe('quota unavailable')
})
