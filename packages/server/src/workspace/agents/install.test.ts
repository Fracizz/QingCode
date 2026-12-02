import { describe, expect, it } from 'vitest'
import { AgentInstallError, installAgent, type InstallDeps } from './install'

const env = { platform: 'linux', pathValue: '/usr/bin', delimiter: ':', home: '/home/u' }

function deps(overrides: Partial<InstallDeps> = {}): InstallDeps & { calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    env,
    exists: (file) => file === '/usr/bin/npm',
    runNpm: async (npm, args) => {
      calls.push([npm, ...args])
      return { status: 0, stdout: '', stderr: '', timedOut: false }
    },
    probe: ({ path }) => path
      ? { found: true, path, version: '1.2.3' }
      : { found: true, path: '/home/u/.npm-global/bin/codex', version: '1.2.3' },
    ...overrides,
  }
}

describe('installAgent', () => {
  it('用解析到的 npm 安装官方包，并返回刚装好的可执行文件', async () => {
    const d = deps()
    const result = await installAgent({ agent: 'codex', source: 'china' }, d, () => '/home/u/.npm-global')
    expect(d.calls).toEqual([[
      '/usr/bin/npm', 'install', '--global', '@openai/codex@latest', '--registry=https://registry.npmmirror.com/',
    ]])
    expect(result).toEqual({ path: '/home/u/.npm-global/bin/codex', version: '1.2.3', autoResolved: true })
  })

  it('PATH 解析到的是另一份时提示客户端保存路径', async () => {
    const d = deps({
      probe: ({ path }) => path ? { found: true, path, version: '2.0.0' } : { found: true, path: '/opt/old/codex', version: '0.1.0' },
    })
    const result = await installAgent({ agent: 'codex', source: 'official' }, d, () => '/home/u/.npm-global')
    expect(result).toEqual({ path: '/home/u/.npm-global/bin/codex', version: '2.0.0', autoResolved: false })
  })

  it('npm 失败时带固定错误码与裁剪后的摘要', async () => {
    const d = deps({
      runNpm: async () => ({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found', timedOut: false }),
    })
    const error = await installAgent({ agent: 'pi', source: 'official' }, d, () => undefined).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentInstallError)
    expect(error).toMatchObject({ code: 'install_failed', message: 'npm 安装失败\nnpm error code E404\nnpm error 404 Not Found' })
  })

  it('安装成功但无法运行 --version 时报告未验证', async () => {
    const d = deps({ probe: ({ path }) => ({ found: false, path: path ?? '' }) })
    await expect(installAgent({ agent: 'claude', source: 'official' }, d, () => '/usr/local'))
      .rejects.toMatchObject({ code: 'install_unverified' })
  })
})
