import { describe, expect, it } from 'vitest'
import { agentInstallCommandText } from '@qn/protocol'
import { judgeUpdate, parseUpdateParams, planUpdate, tailUpdateOutput } from './updateLogic'

describe('parseUpdateParams', () => {
  it('需要有效 agent，沿用 agent.updates 的路径校验', () => {
    expect(parseUpdateParams({ agent: 'claude', source: 'china', claudePath: ' /x/claude ' }))
      .toEqual({ agent: 'claude', source: 'china', paths: { claude: '/x/claude' } })
    expect(parseUpdateParams({ agent: 'codex' })).toEqual({ agent: 'codex', source: 'official', paths: {} })
    expect(parseUpdateParams({})).toBeNull()
    expect(parseUpdateParams({ agent: 'bash' })).toBeNull()
    expect(parseUpdateParams({ agent: 'pi', piPath: '["node","x"]' })).toBeNull()
    expect(parseUpdateParams(null)).toBeNull()
  })
})

describe('planUpdate', () => {
  const npmInfo = { agent: 'codex' as const, method: 'npm' as const, command: agentInstallCommandText('codex', 'official'), runnable: true }

  it('npm：参数与 agent.install 一致，Windows 经 cmd.exe', () => {
    const plan = planUpdate(npmInfo, '/usr/bin/codex', '/usr/bin/npm', 'official', 'linux')!
    expect(plan.text).toBe(npmInfo.command)
    expect(plan.spec).toEqual({
      command: '/usr/bin/npm',
      args: ['install', '--global', '@openai/codex@latest', '--registry=https://registry.npmjs.org/'],
      verbatim: false,
    })
    const win = planUpdate(npmInfo, 'C:\\codex.cmd', 'C:\\nodejs\\npm.cmd', 'official', 'win32', 'cmd.exe')!
    expect(win.spec.command).toBe('cmd.exe')
    expect(win.spec.verbatim).toBe(true)
    expect(win.spec.args.at(-1)).toContain('npm.cmd')
  })

  it('native 与 codex 自更新：运行已解析的可执行文件加 update', () => {
    const claude = planUpdate({ agent: 'claude', method: 'native', command: 'claude update', runnable: true }, '/h/.local/bin/claude', 'npm', 'official', 'linux')!
    expect(claude).toEqual({ text: 'claude update', spec: { command: '/h/.local/bin/claude', args: ['update'], verbatim: false } })
    const codex = planUpdate({ agent: 'codex', method: 'unknown', command: 'codex update', runnable: true }, '/opt/codex', 'npm', 'official', 'linux')!
    expect(codex.spec.args).toEqual(['update'])
    const shim = planUpdate({ agent: 'codex', method: 'unknown', command: 'codex update', runnable: true }, 'C:\\x\\codex.cmd', 'npm.cmd', 'official', 'win32')!
    expect(shim.spec.command).toBe('cmd.exe')
  })

  it('非 runnable 或不在白名单的命令不执行', () => {
    expect(planUpdate({ agent: 'codex', method: 'brew', command: 'brew upgrade --cask codex' }, '/x', 'npm', 'official', 'linux')).toBeNull()
    expect(planUpdate({ agent: 'pi', method: 'unknown' }, '/x', 'npm', 'official', 'linux')).toBeNull()
    expect(planUpdate({ agent: 'pi', method: 'native', command: 'rm -rf /', runnable: true }, '/x', 'npm', 'official', 'linux')).toBeNull()
  })
})

describe('judgeUpdate', () => {
  it('latest 已知：达到 latest 即成功', () => {
    expect(judgeUpdate('1.0.0', '1.2.0', '1.2.0')).toBe(true)
    expect(judgeUpdate('1.0.0', '1.1.0', '1.2.0')).toBe(false)
    expect(judgeUpdate('1.2.0', '1.2.0', '1.2.0')).toBe(true)
  })
  it('latest 未知：必须高于升级前', () => {
    expect(judgeUpdate('1.0.0', '1.0.1', undefined)).toBe(true)
    expect(judgeUpdate('1.0.0', '1.0.0', undefined)).toBe(false)
    expect(judgeUpdate(undefined, '1.0.0', undefined)).toBe(false)
  })
  it('升级后读不到版本一律失败', () => {
    expect(judgeUpdate('1.0.0', undefined, '1.2.0')).toBe(false)
  })
})

describe('tailUpdateOutput', () => {
  it('去掉 ANSI 与进度条回车，只保留末尾', () => {
    const raw = '\u001b[32mok\u001b[0m\n10%\r50%\r100%\n\u001b]0;title\u0007done\n'
    expect(tailUpdateOutput(raw)).toBe('ok\n100%\ndone')
  })
  it('超过 4 KiB 时按字节截取末尾且不切断中文字符', () => {
    const text = `${'头'.repeat(3000)}\n${'尾'.repeat(1000)}`
    const out = tailUpdateOutput(text)
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(4096)
    expect(out.endsWith('尾')).toBe(true)
    expect(out).not.toContain('\ufffd')
  })
})
