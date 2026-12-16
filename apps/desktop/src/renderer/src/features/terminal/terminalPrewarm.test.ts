import { describe, expect, it } from 'vitest'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { connectionPrewarmPlan, prewarmDeclaration } from './terminalPrewarm'

describe('终端预热声明', () => {
  it('连接就绪后只提前准备已开启预热且可用的 Claude，选中项目后交给项目声明', () => {
    const settings = mergeAppSettings(defaultAppSettings(), {
      terminalPrewarm: { win: true, offline: true, missing: true, disabled: true },
      agents: {
        win: { claude: { path: 'D:/bin/claude.exe' }, pi: { conversationMode: 'terminal' } },
        disabled: { claude: { enabled: false } },
      },
    })
    const ready = { state: 'ready' }
    const states = { win: ready, other: ready, offline: { state: 'connecting' }, missing: ready, disabled: ready }
    const agents = { missing: { claude: { state: 'unavailable' } } }
    const plan = connectionPrewarmPlan(settings, states, agents, null)
    expect(plan).toEqual([['win', { kind: 'claude', runtime: { claudePath: 'D:/bin/claude.exe' } }]])
    expect(connectionPrewarmPlan(settings, states, agents, 'other')).toEqual(plan)
    expect(connectionPrewarmPlan(settings, states, agents, 'win')).toEqual([])
    expect(prewarmDeclaration(settings, 'win', 'D:/repo').agents).toContainEqual(plan[0]![1])
    const sdk = mergeAppSettings(settings, { agents: { win: { claude: { terminalView: 'sdk' } } } })
    expect(connectionPrewarmPlan(sdk, states, agents, null)).toEqual([])
    expect(prewarmDeclaration(sdk, 'win', 'D:/repo').agents).toEqual([{ kind: 'pi' }])
  })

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
