import { describe, expect, it } from 'vitest'
import { compareReleaseVersions, isOlderBuild, replaceDecision } from './versionOrder'

describe('compareReleaseVersions', () => {
  it('按 SemVer 比较发行号与预发布标识', () => {
    expect(compareReleaseVersions('0.0.6-beta.2', '0.0.5-beta.73')).toBe(1)
    expect(compareReleaseVersions('0.0.5', '0.0.5-beta.73')).toBe(1)
    expect(compareReleaseVersions('0.0.5-beta.9', '0.0.5-beta.73')).toBe(-1)
    expect(compareReleaseVersions('0.0.5-beta', '0.0.5-beta.1')).toBe(-1)
    expect(compareReleaseVersions('0.0.5-1', '0.0.5-beta')).toBe(-1)
    expect(compareReleaseVersions('1.0.0', '0.9.9')).toBe(1)
  })

  it('忽略构建哈希', () => {
    expect(compareReleaseVersions('0.0.5+aaa', '0.0.5+bbb')).toBe(0)
  })

  it('无法解析时返回 null', () => {
    expect(compareReleaseVersions('dev', '0.0.5')).toBeNull()
  })
})

describe('replaceDecision', () => {
  it('不同发行号只升不降', () => {
    expect(replaceDecision({ version: '0.0.5-beta.73+7338e8da42cd' }, { version: '0.0.6-beta.2+ecee98f188f6' })).toBe('upgrade')
    expect(replaceDecision({ version: '0.0.6-beta.2+ecee98f188f6' }, { version: '0.0.5-beta.73+7338e8da42cd' })).toBe('keep')
  })

  it('同一发行号的不同构建按构建时间比较', () => {
    expect(replaceDecision({ version: '0.0.5+aaa', builtAt: 1 }, { version: '0.0.5+bbb', builtAt: 2 })).toBe('upgrade')
    expect(replaceDecision({ version: '0.0.5+aaa', builtAt: 2 }, { version: '0.0.5+bbb', builtAt: 1 })).toBe('keep')
  })

  it('缺构建时间或无法解析时分不出先后，完全相同不替换', () => {
    expect(replaceDecision({ version: '0.0.5+aaa' }, { version: '0.0.5+bbb', builtAt: 2 })).toBe('unordered')
    expect(replaceDecision({ version: '0.0.5+aaa', builtAt: 2 }, { version: '0.0.5+bbb', builtAt: 2 })).toBe('unordered')
    expect(replaceDecision({ version: 'dev' }, { version: '0.0.5' })).toBe('unordered')
    expect(replaceDecision({ version: '0.0.5+aaa', builtAt: 1 }, { version: '0.0.5+aaa', builtAt: 9 })).toBe('keep')
  })
})

describe('isOlderBuild', () => {
  it('仅在确定更旧时为真', () => {
    expect(isOlderBuild({ version: '0.0.5-beta.73+x' }, { version: '0.0.6-beta.2+y' })).toBe(true)
    expect(isOlderBuild({ version: '0.0.6-beta.2+y' }, { version: '0.0.5-beta.73+x' })).toBe(false)
    expect(isOlderBuild({ version: '0.0.5+a', builtAt: 1 }, { version: '0.0.5+b', builtAt: 2 })).toBe(true)
    expect(isOlderBuild({ version: '0.0.5+a' }, { version: '0.0.5+b', builtAt: 2 })).toBe(false)
    expect(isOlderBuild({ version: '0.0.5+a' }, { version: '0.0.5+a' })).toBe(false)
    expect(isOlderBuild({ version: 'dev' }, { version: '0.0.5' })).toBe(false)
  })
})
