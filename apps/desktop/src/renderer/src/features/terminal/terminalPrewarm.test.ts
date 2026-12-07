import { describe, expect, it } from 'vitest'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { prewarmDeclaration } from './terminalPrewarm'

describe('终端预热声明', () => {
  it('按连接开关，关闭时声明空集合', () => {
    const settings = mergeAppSettings(defaultAppSettings(), { agents: { ssh1: { claude: { conversationMode: 'terminal' } } } })
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app')).toEqual({ cwd: '/srv/app', shell: false, agents: [] })
  })

  it('开启后预热 Shell 与默认方式为终端且已启用的 Agent', () => {
    const settings = mergeAppSettings(defaultAppSettings(), {
      terminalPrewarm: { ssh1: true },
      agents: { ssh1: { claude: { conversationMode: 'terminal', path: '/opt/claude' }, pi: { conversationMode: 'terminal', enabled: false } } },
    })
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app')).toEqual({
      cwd: '/srv/app', shell: true, agents: [{ kind: 'claude', runtime: { claudePath: '/opt/claude' } }],
    })
    expect(prewarmDeclaration(settings, 'local', '/srv/app').shell).toBe(false)
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app', { claude: { state: 'unavailable' } }).agents).toEqual([])
  })

  it('设置里关闭后从持久化数据中移除', () => {
    const on = mergeAppSettings(defaultAppSettings(), { terminalPrewarm: { ssh1: true } })
    expect(on.terminalPrewarm).toEqual({ ssh1: true })
    expect(mergeAppSettings(on, { terminalPrewarm: { ssh1: false } }).terminalPrewarm).toBeUndefined()
  })
})
