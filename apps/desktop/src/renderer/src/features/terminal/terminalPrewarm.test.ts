import { describe, expect, it } from 'vitest'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { connectionPrewarmPlan, prewarmDeclaration } from './terminalPrewarm'

describe('终端预热声明', () => {
  it('连接就绪后只提前准备已开启预热且可用的 Claude，选中项目后交给项目声明', () => {
    const settings = mergeAppSettings(defaultAppSettings(), {
      terminalPrewarm: { other: false },
      agents: {
        win: { claude: { terminalView: 'chat', path: 'D:/bin/claude.exe' }, pi: { conversationMode: 'terminal' } },
        missing: { claude: { terminalView: 'chat' } }, other: { claude: { terminalView: 'chat' } },
        disabled: { claude: { enabled: false, terminalView: 'chat' } },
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

  it('未设置的连接默认预热 Shell，Claude 使用 SDK 时不预热 CLI，关闭时只撤销该连接的声明', () => {
    const settings = mergeAppSettings(defaultAppSettings(), { terminalPrewarm: { ssh1: false } })
    expect(prewarmDeclaration(settings, 'local', '/srv/app')).toEqual({
      cwd: '/srv/app', shell: true, agents: [],
    })
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app')).toEqual({ cwd: '/srv/app', shell: false, agents: [] })
  })

  it('开启后预热 Shell 与默认方式为终端且已启用的 Agent', () => {
    const settings = mergeAppSettings(defaultAppSettings(), {
      terminalPrewarm: { ssh1: true },
      agents: { ssh1: { claude: { terminalView: 'terminal', path: '/opt/claude' }, pi: { conversationMode: 'terminal', enabled: false } } },
    })
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app')).toEqual({
      cwd: '/srv/app', shell: true, agents: [{ kind: 'claude', runtime: { claudePath: '/opt/claude' } }],
    })
    expect(prewarmDeclaration(settings, 'local', '/srv/app').shell).toBe(true)
    expect(prewarmDeclaration(settings, 'ssh1', '/srv/app', { claude: { state: 'unavailable' } }).agents).toEqual([])
  })

  it('显式开启和关闭都保留在设置里', () => {
    const on = mergeAppSettings(defaultAppSettings(), { terminalPrewarm: { ssh1: true } })
    expect(on.terminalPrewarm).toEqual({ ssh1: true })
    expect(mergeAppSettings(on, { terminalPrewarm: { ssh1: false } }).terminalPrewarm).toEqual({ ssh1: false })
  })
})
