import path from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { createAgentAuthProbe, parseAuthStatus } from './authStatus'

const execFile = vi.hoisted(() => vi.fn<(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
  callback: (error: { code: number } | null, stdout: string, stderr: string) => void,
) => object>())
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), execFile }))
vi.mock('../../claude/resolve', () => ({ resolveClaudeExecutable: () => ({ path: 'claude-test' }) }))
vi.mock('../../pi/resolve', () => ({ resolvePiExecutable: () => ({ command: 'pi-test', args: [], shell: false }) }))

beforeEach(() => { execFile.mockReset() })

it('Claude 使用对话配置目录，结果仅包含认证状态', async () => {
  const claudeConfigDir = path.resolve('claude-profile')
  execFile.mockImplementation((_file, args, _, done) => {
    done(null, args[0] === '--version' ? '2.1.331 (Claude Code)' : JSON.stringify({
      loggedIn: true, authMethod: 'claude.ai', email: 'local@example.test',
    }), '')
    return {}
  })
  const probe = createAgentAuthProbe()
  await expect(probe('claude', { claudeConfigDir }, false)).resolves.toEqual({ status: 'loggedIn' })
  expect(execFile.mock.calls.map(([, args]) => args)).toEqual([['--version'], ['auth', 'status', '--json']])
  expect(execFile.mock.calls[1]?.[2].env.CLAUDE_CONFIG_DIR).toBe(claudeConfigDir)
})

it('pi 只用所选提供方做离线查询并关闭刷新', async () => {
  execFile.mockImplementation((_file, args, _, done) => {
    if (args[0] === '--version') done(null, '1.6.0', '')
    else done({ code: 1 }, '{"status":"not_ready"}', '')
    return {}
  })
  const probe = createAgentAuthProbe()
  await expect(probe('pi', {}, false)).resolves.toEqual({ status: 'providerRequired' })
  await expect(probe('pi', { provider: 'openai-codex' }, false)).resolves.toEqual({ status: 'required' })
  expect(execFile.mock.calls.map(([, args]) => args)).toEqual([
    ['--version'], ['auth', 'check', '--provider', 'openai-codex', '--json', '--no-refresh', '--offline'],
  ])
})

it('旧版 CLI 不执行可能被当作提示词的命令，TLS 不接受自定义程序路径', async () => {
  execFile.mockImplementation((_file, args, _, done) => {
    expect(args).toEqual(['--version'])
    done(null, '1.5.0', '')
    return {}
  })
  const probe = createAgentAuthProbe()
  await expect(probe('pi', { provider: 'openai' }, false)).resolves.toEqual({ status: 'unknown' })
  await expect(probe('codex', { codexPath: '/tmp/custom' }, true)).resolves.toEqual({ status: 'unknown' })
  expect(execFile).toHaveBeenCalledTimes(1)
})

it('非登录错误和无有效输出显示未知，API key 仅返回枚举', () => {
  expect(parseAuthStatus('codex', { code: 1, stdout: '', stderr: 'Error checking login status: permission denied' })).toBe('unknown')
  expect(parseAuthStatus('codex', { code: 0, stdout: '', stderr: 'API key configured - sk-****' })).toBe('apiKey')
  expect(parseAuthStatus('claude', { code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' })).toBe('required')
  expect(parseAuthStatus('pi', null)).toBe('unknown')
  expect(parseAuthStatus('pi', { code: 1, stdout: '{"status":"not_ready","reason":"provider_not_found"}', stderr: '' })).toBe('unknown')
})
