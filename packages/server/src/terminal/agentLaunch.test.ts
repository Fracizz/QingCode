import { describe, expect, it } from 'vitest'
import { agentTerminalArgs } from '@qn/protocol'
import { parseAgentLaunch, planAccountTerminal, planAgentLaunch, quotePosix, quotePowerShell, type AgentLaunchDeps } from './agentLaunch'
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
  it('仅新建终端聊天保留入口标记，续接和其他 Agent 忽略它', () => {
    expect(parseAgentLaunch({ kind: 'claude', newChat: true }).newChat).toBe(true)
    expect(parseAgentLaunch({ kind: 'claude', from: 'abc', newChat: true }).newChat).toBeUndefined()
    for (const kind of ['codex', 'pi']) expect(parseAgentLaunch({ kind, newChat: true }).newChat).toBeUndefined()
  })

  it('拒绝非法会话 id 与无来源的分支', () => {
    expect(() => parseAgentLaunch({ kind: 'claude', from: 'a; rm -rf /' })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'claude', fork: true })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'gemini' })).toThrow()
  })

  it('保留合法字段并去掉空路径', () => {
    expect(parseAgentLaunch({ kind: 'codex', runtime: { codexPath: ' ', codexHome: '/h/.codex' }, from: 'abc', fork: true }, 'linux'))
      .toEqual({ kind: 'codex', runtime: { codexHome: '/h/.codex' }, from: 'abc', fork: true })
  })

  it('模型与强度只用于新建 Claude 会话，且只接受模型 ID 与官方档位', () => {
    expect(parseAgentLaunch({ kind: 'claude', model: 'claude-opus-5-5[1m]', effort: 'high' }))
      .toEqual({ kind: 'claude', model: 'claude-opus-5-5[1m]', effort: 'high' })
    expect(() => parseAgentLaunch({ kind: 'claude', model: 'opus; rm -rf /' })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'claude', effort: 'turbo' })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'claude', from: 'abc', model: 'opus' })).toThrow()
    expect(() => parseAgentLaunch({ kind: 'codex', effort: 'high' })).toThrow()
  })

  it('只有分支接受名称，换行和控制字符不会进入 CLI 参数', () => {
    const forkAt = '10000000-0000-4000-8000-000000000000'
    expect(parseAgentLaunch({ kind: 'claude', from: 'abc', fork: true, forkAt })).toEqual({ kind: 'claude', from: 'abc', fork: true, forkAt })
    for (const invalid of [{ kind: 'claude', from: 'abc', forkAt }, { kind: 'pi', from: 'abc', fork: true, forkAt },
      { kind: 'claude', from: 'abc', fork: true, forkAt: 'a;b' }]) expect(() => parseAgentLaunch(invalid)).toThrow()
    expect(parseAgentLaunch({ kind: 'claude', from: 'abc', fork: true, forkName: '阶段一\n阶段二\u001b（分支）' }))
      .toEqual({ kind: 'claude', from: 'abc', fork: true, forkName: '阶段一 阶段二 （分支）' })
    expect(parseAgentLaunch({ kind: 'claude', from: 'abc', forkName: '续接不能改名' }))
      .toEqual({ kind: 'claude', from: 'abc' })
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

  it('npm 脚本形式的 CLI 在登录 Shell 重置 PATH 后仍能找到配套 node', () => {
    const line = (kind: 'codex' | 'pi', dir: string) => planAgentLaunch({ kind }, {
      ...deps(), resolveExecutable: () => `${dir}/${kind}`, nodeDir: () => dir,
    }).args[2]
    expect(line('codex', '/home/u/.nvm/versions/node/v22.1.0/bin'))
      .toMatch(/^env PATH=\/home\/u\/\.nvm\/versions\/node\/v22\.1\.0\/bin:"\$PATH" \/home\/u\/\.nvm\/versions\/node\/v22\.1\.0\/bin\/codex/)
    expect(line('pi', '/opt/my node/bin')).toMatch(/^env PATH='\/opt\/my node\/bin':"\$PATH" '\/opt\/my node\/bin\/pi'/)
  })

  it('接续时会话 id 沿用原会话，分支时生成新 id', () => {
    expect(planAgentLaunch({ kind: 'claude', from: 'old' }, deps()).info).toEqual({ kind: 'claude', sessionId: 'old', from: 'old' })
    const fork = planAgentLaunch({ kind: 'claude', from: 'old', fork: true }, deps())
    expect(fork.info.sessionId).toBe('11111111-2222-3333-4444-555555555555')
    expect(fork.args[2]).toContain('--fork-session --resume old')
    // 分支可带来源的思考强度，续接不带。
    expect(planAgentLaunch({ kind: 'claude', from: 'old', fork: true, effort: 'high' }, deps(), undefined, '2.1.346').args[2]).toContain('--resume old --effort high')
    expect(planAgentLaunch({ kind: 'claude', from: 'old', effort: 'high' }, deps(), undefined, '2.1.346').args[2]).not.toContain('--effort')
    // Codex 不能预先指定 id；pi 分支也不能。
    expect(planAgentLaunch({ kind: 'codex' }, deps()).info).toEqual({ kind: 'codex' })
    expect(planAgentLaunch({ kind: 'pi', from: 'p', fork: true }, deps()).info).toEqual({ kind: 'pi', from: 'p', fork: true })
  })

  it('新建 Claude 会话带模型；强度仅在已验证的 CLI 版本上传入', () => {
    const launch = { kind: 'claude' as const, model: 'claude-sonnet-5-5', effort: 'xhigh' }
    const current = planAgentLaunch(launch, deps(), undefined, '2.1.346')
    expect(current.args[2]).toBe('/home/u/.local/bin/claude --session-id 11111111-2222-3333-4444-555555555555 --model claude-sonnet-5-5 --effort xhigh; exec /bin/zsh -l')
    expect(current.effort).toBe('xhigh')
    // 旧版或版本未知的 CLI 不认识 --effort 会直接退出，只传模型。
    for (const version of ['2.1.300', undefined]) {
      const old = planAgentLaunch(launch, deps(), undefined, version)
      expect(old.args[2]).toBe('/home/u/.local/bin/claude --session-id 11111111-2222-3333-4444-555555555555 --model claude-sonnet-5-5; exec /bin/zsh -l')
      expect(old.effort).toBeUndefined()
    }
  })

  it('找不到可执行文件时交给 Shell 按 PATH 查找', () => {
    const plan = planAgentLaunch({ kind: 'codex', runtime: { codexHome: '/h/.codex' } }, deps({ resolveExecutable: () => null }))
    expect(plan.args[2]).toBe('codex; exec /bin/zsh -l')
    expect(plan.env).toEqual({ CODEX_HOME: '/h/.codex' })
  })

  it('pi 用进程级开关直接自报 OSC 7501 状态，不依赖终端应答查询', () => {
    expect(planAgentLaunch({ kind: 'pi' }, deps()).env).toEqual({ PI_PROGRAM_STATUS: '1' })
    expect(planAgentLaunch({ kind: 'pi' }, deps({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' } })).env).toEqual({ PI_PROGRAM_STATUS: '1' })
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

describe('对话转终端：fork 在 Windows / POSIX 都只用官方参数', () => {
  const NEW_ID = '11111111-2222-3333-4444-555555555555'
  const posix = () => deps({ resolveExecutable: (kind) => `/usr/local/bin/${kind}` })
  const win = () => deps({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    resolveExecutable: (kind) => `C:\\bin\\${kind}.cmd`,
  })

  it('POSIX：Claude 预设新 id 并 --fork-session --resume，Codex/pi 用 fork 子命令/参数', () => {
    const claude = planAgentLaunch({ kind: 'claude', from: 'session-a', fork: true }, posix())
    expect(claude.args[2]).toBe(`/usr/local/bin/claude --session-id ${NEW_ID} --fork-session --resume session-a; exec /bin/zsh -l`)
    expect(claude.info).toEqual({ kind: 'claude', sessionId: NEW_ID, from: 'session-a', fork: true })
    const codex = planAgentLaunch({ kind: 'codex', from: 'thread-a', fork: true }, posix())
    expect(codex.args[2]).toBe('/usr/local/bin/codex fork thread-a; exec /bin/zsh -l')
    expect(codex.info).toEqual({ kind: 'codex', from: 'thread-a', fork: true })
    const pi = planAgentLaunch({ kind: 'pi', from: 'pi-a', fork: true }, posix())
    expect(pi.args[2]).toBe('/usr/local/bin/pi --fork pi-a; exec /bin/zsh -l')
    expect(pi.info).toEqual({ kind: 'pi', from: 'pi-a', fork: true })
  })

  it('Windows：PowerShell -NoExit 的 & 调用，分支参数逐项加引号', () => {
    const w = win()
    expect(planAgentLaunch({ kind: 'claude', from: 'session-a', fork: true }, w).args).toEqual([
      '-NoLogo', '-NoExit', '-Command',
      `& 'C:\\bin\\claude.cmd' '--session-id' '${NEW_ID}' '--fork-session' '--resume' 'session-a'`,
    ])
    expect(planAgentLaunch({ kind: 'codex', from: 'thread-a', fork: true }, w).args[3])
      .toBe(`& 'C:\\bin\\codex.cmd' 'fork' 'thread-a'`)
    expect(planAgentLaunch({ kind: 'pi', from: 'pi-a', fork: true }, w).args[3])
      .toBe(`& 'C:\\bin\\pi.cmd' '--fork' 'pi-a'`)
  })

  it('Claude 和 pi 创建分支时原生保存标题，标题通过环境交给 Shell', () => {
    const forkName = "deploy's pkg & k3s（分支）"
    const claude = planAgentLaunch({ kind: 'claude', from: 'old', fork: true, forkName }, posix(), undefined, '2.1.319')
    const pi = planAgentLaunch({ kind: 'pi', from: 'old', fork: true, forkName }, posix(), undefined, '1.6.1')
    expect(claude.args[2]).toContain('--fork-session --resume old --name="$QINGCODE_TERMINAL_FORK_NAME"')
    expect(pi.args[2]).toContain('--fork old --name "$QINGCODE_TERMINAL_FORK_NAME"')
    for (const plan of [claude, pi]) {
      expect(plan.args.join(' ')).not.toContain(forkName)
      expect(plan.env.QINGCODE_TERMINAL_FORK_NAME).toBe(forkName)
      expect(plan.info.forkName).toBe(forkName)
    }
  })

  it('Windows 批处理垫片不会将标题标点解释为命令或变量', () => {
    const plan = planAgentLaunch({ kind: 'pi', from: 'old', fork: true, forkName: '"A&B | %PATH%! (fork)' }, win(), undefined, '1.6.1')
    expect(plan.args[3]).toContain("'--fork' 'old' '--name' $env:QINGCODE_TERMINAL_FORK_NAME")
    expect(plan.env.QINGCODE_TERMINAL_FORK_NAME).toBe('＂A＆B ｜ ％PATH％！ （fork）')
  })

  it('旧版 CLI、Codex 和直接续接沿用原启动参数', () => {
    const forkName = '阶段一（分支）'
    for (const [kind, version, fork] of [
      ['claude', '2.1.75', true], ['pi', '0.77.0', true], ['codex', '0.175.0', true],
      ['claude', undefined, true], ['claude', '2.1.319', false],
    ] as const) {
      const plan = planAgentLaunch({ kind, from: 'old', fork, forkName }, posix(), undefined, version)
      expect(plan.args[2]).not.toContain('--name')
      expect(plan.env.QINGCODE_TERMINAL_FORK_NAME).toBeUndefined()
      expect(plan.info.forkName).toBeUndefined()
    }
  })

  it('启动命令不带自动审批或 prompt 注入参数', () => {
    for (const factory of [posix, win]) {
      for (const launch of [
        { kind: 'claude', from: 'session-a', fork: true },
        { kind: 'codex', from: 'thread-a', fork: true },
        { kind: 'pi', from: 'pi-a', fork: true },
      ] as const) {
        const command = planAgentLaunch(launch, factory()).args.join(' ')
        expect(command).not.toMatch(/dangerously|bypassPermissions|--print|\s-p\b/)
        // 放权只能由会话内确认后的重启附带，启动请求里的同名字段一律忽略。
        const parsed = parseAgentLaunch({ ...launch, fullAccess: true, access: 'fullAccess', args: ['--dangerously-skip-permissions'] })
        expect(planAgentLaunch(parsed, factory()).args.join(' ')).not.toMatch(/dangerously|bypassPermissions/)
        // 对话侧会话 id 原样交给 CLI，保证官方 CLI 能认出原会话。
        expect(command).toContain(launch.from)
      }
    }
  })
})

it('account terminals on Windows launch only the configured CLI or an interactive PowerShell', () => {
  const windows = deps({ platform: 'win32', resolveExecutable: (kind) => 'D:\\Agent tools\\' + kind + '.exe' })
  expect(planAccountTerminal({ kind: 'codex' }, windows)).toMatchObject({
    args: ['-NoLogo'], accountCommand: "& 'D:\\Agent tools\\codex.exe'",
  })
  expect(planAccountTerminal({ kind: 'claude' }, windows)).toMatchObject({
    args: ['-NoLogo', '-Command', "& 'D:\\Agent tools\\claude.exe'"], accountCommand: '/',
  })
})
