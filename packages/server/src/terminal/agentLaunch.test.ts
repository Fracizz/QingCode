import { describe, expect, it } from 'vitest'
import { agentTerminalArgs } from '@qn/protocol'
import { parseAgentLaunch, planAgentLaunch, quotePosix, quotePowerShell, type AgentLaunchDeps } from './agentLaunch'
import { buildEnv } from './logic'

function deps(overrides: Partial<AgentLaunchDeps> = {}): AgentLaunchDeps {
  return {
    platform: 'linux',
    env: {},
    resolveExecutable: () => '/home/u/.local/bin/claude',
    newSessionId: () => '11111111-2222-3333-4444-555555555555',
    defaultShell: '/bin/zsh',
    ...overrides,
  }
}

describe('agentTerminalArgs', () => {
  it('按官方参数新建、接续与分支', () => {
    expect(agentTerminalArgs('claude', { sessionId: 's1' })).toEqual(['--session-id', 's1'])
    expect(agentTerminalArgs('claude', { from: 'a' })).toEqual(['--resume', 'a'])
    expect(agentTerminalArgs('claude', { sessionId: 'b', from: 'a', fork: true })).toEqual(['--session-id', 'b', '--fork-session', '--resume', 'a'])
    expect(agentTerminalArgs('codex', {})).toEqual([])
    expect(agentTerminalArgs('codex', { from: 'a' })).toEqual(['resume', 'a'])
    expect(agentTerminalArgs('codex', { from: 'a', fork: true })).toEqual(['fork', 'a'])
    expect(agentTerminalArgs('pi', { sessionId: 's' })).toEqual(['--session-id', 's'])
    expect(agentTerminalArgs('pi', { from: 'a' })).toEqual(['--session', 'a'])
    expect(agentTerminalArgs('pi', { from: 'a', fork: true })).toEqual(['--fork', 'a'])
  })
})

describe('parseAgentLaunch', () => {
  it('拒绝非法会话 id 与无来源的分支', () => {
    expect(() => parseAgentLaunch({ kind: 'claude', from: 'a; rm -rf /' })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'claude', fork: true })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'gemini' })).toThrow()
  })

  it('保留合法字段并去掉空路径', () => {
    expect(parseAgentLaunch({ kind: 'codex', runtime: { codexPath: ' ', codexHome: '/h/.codex' }, from: 'abc', fork: true }, 'linux'))
      .toEqual({ kind: 'codex', runtime: { codexHome: '/h/.codex' }, from: 'abc', fork: true })
  })
})

describe('planAgentLaunch', () => {
  it('POSIX 在登录 Shell 里运行 CLI，退出后回到 Shell', () => {
    const plan = planAgentLaunch({ kind: 'claude', runtime: { claudeConfigDir: '/cfg dir' } }, deps())
    expect(plan.shell).toBe('/bin/zsh')
    expect(plan.args).toEqual(['-l', '-c', `/home/u/.local/bin/claude --session-id 11111111-2222-3333-4444-555555555555; exec /bin/zsh -l`])
    expect(plan.env).toEqual({ CLAUDE_CONFIG_DIR: '/cfg dir' })
    expect(plan.info).toEqual({ kind: 'claude', sessionId: '11111111-2222-3333-4444-555555555555' })
  })

  it('接续时会话 id 沿用原会话，分支时生成新 id', () => {
    expect(planAgentLaunch({ kind: 'claude', from: 'old' }, deps()).info).toEqual({ kind: 'claude', sessionId: 'old', from: 'old' })
    const fork = planAgentLaunch({ kind: 'claude', from: 'old', fork: true }, deps())
    expect(fork.info.sessionId).toBe('11111111-2222-3333-4444-555555555555')
    expect(fork.args[2]).toContain('--fork-session --resume old')
    // Codex 不能预先指定 id；pi 分支也不能。
    expect(planAgentLaunch({ kind: 'codex' }, deps()).info).toEqual({ kind: 'codex' })
    expect(planAgentLaunch({ kind: 'pi', from: 'p', fork: true }, deps()).info).toEqual({ kind: 'pi', from: 'p', fork: true })
  })

  it('找不到可执行文件时交给 Shell 按 PATH 查找', () => {
    const plan = planAgentLaunch({ kind: 'codex', runtime: { codexHome: '/h/.codex' } }, deps({ resolveExecutable: () => null }))
    expect(plan.args[2]).toBe('codex; exec /bin/zsh -l')
    expect(plan.env).toEqual({ CODEX_HOME: '/h/.codex' })
  })

  it('Windows 经 PowerShell 的 & 调用并保留 Shell', () => {
    const plan = planAgentLaunch({ kind: 'pi', from: 'abc' }, deps({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      resolveExecutable: () => "C:\\Users\\O'Neil\\AppData\\Roaming\\npm\\pi.cmd",
    }))
    expect(plan.shell).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(plan.args).toEqual(['-NoLogo', '-NoExit', '-Command', "& 'C:\\Users\\O''Neil\\AppData\\Roaming\\npm\\pi.cmd' '--session' 'abc'"])
  })
})

describe('引号与环境', () => {
  it('转义 Shell 特殊字符', () => {
    expect(quotePosix('/a b/it\'s')).toBe(`'/a b/it'\\''s'`)
    expect(quotePosix('--resume')).toBe('--resume')
    expect(quotePowerShell("a'b")).toBe("'a''b'")
  })

  it('终端环境剔除继承的 Agent 会话标记', () => {
    const env = buildEnv({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_CODE_GIT_BASH_PATH: 'x', PATH: '/bin' }, {}, 80, 24)
    expect(env.CLAUDECODE).toBeUndefined()
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('x')
    expect(env.PATH).toBe('/bin')
  })
})
