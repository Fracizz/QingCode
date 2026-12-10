import { describe, expect, it } from 'vitest'
import type { TermAgentLaunch } from '@qn/protocol'
import {
  PREWARM_MAX_CWDS,
  PREWARM_RETRY_DELAYS_MS,
  PREWARM_TTL_MS,
  SHELL_SPEC,
  agentSpec,
  canonicalJson,
  claimSpec,
  desiredSpecs,
  diffSpecs,
  isExpired,
  planDeclarations,
  prewarmPathKey,
  prewarmRetryDelay,
  type PrewarmDeclarationState,
} from './prewarm'

const claude = (runtime?: Record<string, string>): TermAgentLaunch => ({ kind: 'claude', ...(runtime ? { runtime } : {}) })

const declaration = (key: string, declaredAt: number, specs: string[] = [SHELL_SPEC]): PrewarmDeclarationState => ({
  key,
  cwd: key,
  specs,
  declaredAt,
})

describe('规格签名', () => {
  it('canonicalJson 与字段顺序无关，缺省 runtime 等价于空对象', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, null] } })).toBe('{"a":{"c":[3,null],"d":2},"b":1}')
    expect(canonicalJson({ a: undefined, b: 2 })).toBe('{"b":2}')
    expect(agentSpec(claude())).toBe(agentSpec(claude({})))
  })

  it('Agent 规格只取 kind + runtime，重复声明去重', () => {
    const one = agentSpec(claude({ claudePath: '/opt/claude', claudeConfigDir: '/cfg' }))
    const reordered = agentSpec(claude({ claudeConfigDir: '/cfg', claudePath: '/opt/claude' }))
    expect(one).toBe(reordered)
    expect(one).not.toBe(agentSpec(claude({ claudePath: '/other' })))
    expect(one).not.toBe(agentSpec({ kind: 'codex', runtime: { claudePath: '/opt/claude', claudeConfigDir: '/cfg' } }))
    expect(desiredSpecs(true, [claude(), claude()])).toEqual([SHELL_SPEC, agentSpec(claude())])
    expect(desiredSpecs(false, [])).toEqual([])
  })

  it('带 from/fork 的启动计划不属于可领取规格', () => {
    expect(claimSpec()).toBe(SHELL_SPEC)
    expect(claimSpec(claude())).toBe(agentSpec(claude()))
    expect(claimSpec({ kind: 'claude', from: 'session-1' })).toBeNull()
    expect(claimSpec({ kind: 'claude', from: 'session-1', fork: true })).toBeNull()
    expect(claimSpec({ kind: 'claude', fork: false })).toBeNull()
  })
})

describe('路径比较', () => {
  it('Windows 忽略大小写与分隔符，含 SFTP 风格盘符前缀', () => {
    expect(prewarmPathKey('D:\\Work\\Repo\\', 'win32')).toBe('d:/work/repo')
    expect(prewarmPathKey('d:/work/repo', 'win32')).toBe('d:/work/repo')
    expect(prewarmPathKey('/D:/work/./repo', 'win32')).toBe('d:/work/repo')
    expect(prewarmPathKey('D:/work/sub/../repo', 'win32')).toBe('d:/work/repo')
    expect(prewarmPathKey('d:/work/repo', 'win32')).not.toBe(prewarmPathKey('d:/work/repo2', 'win32'))
  })

  it('POSIX 只规整 . 与 ..，区分大小写', () => {
    expect(prewarmPathKey('/work/./repo/../repo', 'linux')).toBe('/work/repo')
    expect(prewarmPathKey('/WORK/repo', 'linux')).not.toBe(prewarmPathKey('/work/repo', 'linux'))
  })
})

describe('声明差集', () => {
  it('仍需要的保留，不再需要的结束，缺少的补齐', () => {
    expect(diffSpecs(['shell', 'agent:a'], ['shell', 'agent:b'])).toEqual({
      add: ['agent:a'],
      keep: ['shell'],
      remove: ['agent:b'],
    })
    expect(diffSpecs([], ['shell'])).toEqual({ add: [], keep: [], remove: ['shell'] })
    expect(diffSpecs(['shell'], [])).toEqual({ add: ['shell'], keep: [], remove: [] })
  })
})

describe('声明、过期与 LRU', () => {
  it('10 分钟未续期即过期；重新声明同一个 cwd 直接续上条目', () => {
    expect(isExpired(0, PREWARM_TTL_MS - 1)).toBe(false)
    expect(isExpired(0, PREWARM_TTL_MS)).toBe(true)
    const plan = planDeclarations([declaration('a', 0), declaration('b', PREWARM_TTL_MS - 1)], {
      key: 'b', cwd: '/b', specs: [SHELL_SPEC], at: PREWARM_TTL_MS,
    })
    // a 已过期（且不是本次声明的 cwd），b 的旧声明被续上，不列入 closedKeys。
    expect(plan.closedKeys).toEqual(['a'])
    expect(plan.declarations).toEqual([{ key: 'b', cwd: '/b', specs: [SHELL_SPEC], declaredAt: PREWARM_TTL_MS }])
  })

  it('空集合清除该 cwd 的声明', () => {
    const plan = planDeclarations([declaration('a', 100), declaration('b', 200)], {
      key: 'a', cwd: '', specs: [], at: 300,
    })
    expect(plan.closedKeys).toEqual(['a'])
    expect(plan.declarations).toEqual([declaration('b', 200)])
  })

  it(`最多 ${PREWARM_MAX_CWDS} 个 cwd，挤出最久未声明的那个`, () => {
    const current = [declaration('a', 100), declaration('b', 200)]
    const plan = planDeclarations(current, { key: 'c', cwd: '/c', specs: [SHELL_SPEC], at: 300 })
    expect(plan.closedKeys).toEqual(['a'])
    expect(plan.declarations.map((item) => item.key)).toEqual(['b', 'c'])
    // 再声明一个 cwd 时，剩下的两个里 declaredAt 最小的 b 被挤出。
    const next = planDeclarations(plan.declarations, { key: 'd', cwd: '/d', specs: [SHELL_SPEC], at: 400 })
    expect(next.closedKeys).toEqual(['b'])
    expect(next.declarations.map((item) => item.key)).toEqual(['c', 'd'])
  })

  it('过期 cwd 与新声明一起按上限清理', () => {
    const current = [declaration('a', 0), declaration('b', 0)]
    const plan = planDeclarations(current, { key: 'c', cwd: '/c', specs: [SHELL_SPEC], at: PREWARM_TTL_MS })
    expect(plan.closedKeys).toEqual(['a', 'b'])
    expect(plan.declarations.map((item) => item.key)).toEqual(['c'])
  })
})

describe('异常退出退避', () => {
  it('30s、2min、5min 之后不再重试，直到下次声明', () => {
    expect(PREWARM_RETRY_DELAYS_MS).toEqual([30_000, 120_000, 300_000])
    expect(prewarmRetryDelay(1)).toBe(30_000)
    expect(prewarmRetryDelay(2)).toBe(120_000)
    expect(prewarmRetryDelay(3)).toBe(300_000)
    expect(prewarmRetryDelay(4)).toBeNull()
    expect(prewarmRetryDelay(99)).toBeNull()
  })
})
