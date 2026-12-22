import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { expandAgentPath } from './agentPath'
import { claudeCandidates } from './claude/resolve'
import { codexCandidates, resolveCodexCommand } from './codexHost'
import { piCandidates } from './pi/resolve'
import { resolveAgentExecutable } from './terminal/agentLaunch'
import { probeCandidates } from './workspace/agents/logic'

const env = { platform: 'linux', pathValue: '/usr/bin', delimiter: ':', home: '/home/u' }

describe('expandAgentPath', () => {
  it('相对路径与 ~ 以主目录为准，绝对路径与裸名字不变', () => {
    expect(expandAgentPath('.local/node/bin/codex', '/home/u', 'linux')).toBe('/home/u/.local/node/bin/codex')
    expect(expandAgentPath('./bin/codex', '/home/u', 'linux')).toBe('/home/u/bin/codex')
    expect(expandAgentPath('~/bin/pi', '/home/u', 'linux')).toBe('/home/u/bin/pi')
    expect(expandAgentPath('/opt/claude', '/home/u', 'linux')).toBe('/opt/claude')
    expect(expandAgentPath('codex', '/home/u', 'linux')).toBe('codex')
  })

  it('Windows 路径', () => {
    const home = 'C:\\Users\\u'
    expect(expandAgentPath('~\\bin\\pi.cmd', home, 'win32')).toBe('C:\\Users\\u\\bin\\pi.cmd')
    expect(expandAgentPath('tools/codex.exe', home, 'win32')).toBe('C:\\Users\\u\\tools\\codex.exe')
    for (const file of ['D:\\x\\codex.exe', 'D:x\\codex.exe', '\\\\srv\\x\\codex.exe', 'codex.cmd']) {
      expect(expandAgentPath(file, home, 'win32')).toBe(file)
    }
  })

  it('三种 Agent 的检测、对话与终端得到同一个绝对路径', () => {
    const file = '.local/node/bin/x'
    const expected = '/home/u/.local/node/bin/x'
    expect(codexCandidates(file, env)).toEqual([expected])
    // 文件不存在时也不能退回相对路径。
    expect(resolveCodexCommand(file, env, () => false).command).toBe(expected)
    expect(claudeCandidates(file, env)).toEqual([expected])
    for (const agent of ['codex', 'claude', 'pi'] as const) expect(probeCandidates(agent, file, env)).toEqual([expected])
    const local = path.join(os.homedir(), '.local', 'node', 'bin', 'x')
    expect(piCandidates(file)).toEqual([local])
    expect(resolveAgentExecutable('codex', { codexPath: file })).toBe(local)
    expect(resolveAgentExecutable('claude', { claudePath: file })).toBe(local)
    expect(resolveAgentExecutable('pi', { piPath: file })).toBe(local)
  })
})
