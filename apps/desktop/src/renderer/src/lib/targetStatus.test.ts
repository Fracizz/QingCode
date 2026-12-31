import { describe, expect, it } from 'vitest'
import { isTargetActive, isTargetBusy, matchTarget, serverUpdateSummary } from './targetStatus'

describe('target status helpers', () => {
  it('连接中与部署中视为忙碌，且属于活动状态', () => {
    expect(isTargetBusy('connecting')).toBe(true)
    expect(isTargetBusy('deploying')).toBe(true)
    expect(isTargetBusy('ready')).toBe(false)
    expect(isTargetActive('ready')).toBe(true)
    expect(isTargetActive('error')).toBe(false)
    expect(isTargetActive('idle')).toBe(false)
  })

  it('按名称、主机、用户名搜索，忽略大小写与首尾空格', () => {
    const target = { name: '测试机 93', kind: 'ssh', host: '192.168.10.93', username: 'root' }
    expect(matchTarget(target, '')).toBe(true)
    expect(matchTarget(target, ' 93 ')).toBe(true)
    expect(matchTarget(target, 'ROOT')).toBe(true)
    expect(matchTarget(target, '10.87')).toBe(false)
    expect(matchTarget({ name: '本机', kind: 'local' }, '本机')).toBe(true)
  })
})

describe('serverUpdateSummary', () => {
  const info = { serverVersion: 'old', protocol: 1, sessionVersion: 'new' }

  it('省略版本号、完整助手列表和零计数', () => {
    expect(serverUpdateSummary({ ...info, sessionAgents: ['claude', 'pi', 'codex'], previousTurns: 0, previousTerminals: 0 }))
      .toBe('新对话已使用新版')
  })

  it('仅提示已更新的助手和仍在使用的资源', () => {
    expect(serverUpdateSummary({ ...info, sessionAgents: ['codex'], previousTurns: 2 }))
      .toBe('Codex 的新对话已使用新版 · 旧版仍有 2 个任务在运行')
    expect(serverUpdateSummary({ ...info, sessionAgents: ['codex'], previousTerminals: 1 }))
      .toBe('Codex 的新对话已使用新版 · 旧版仍有 1 个终端打开')
    expect(serverUpdateSummary({ ...info, sessionAgents: [] })).toBe('有可用更新')
  })
})
