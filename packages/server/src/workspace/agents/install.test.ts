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
    runScript: async (spec) => {
      calls.push([spec.command, ...spec.args])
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

  describe('Windows 没有 npm', () => {
    const win = {
      env: { platform: 'win32', pathValue: 'C:\\Tools', delimiter: ';', home: 'C:\\Users\\u', localAppData: 'C:\\Users\\u\\AppData\\Local', systemRoot: 'C:\\Windows' },
      exists: () => false,
    }
    const exe = 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe'

    it('不自行改用脚本：Codex 提示可用脚本，其他 Agent 仍提示缺 npm', async () => {
      const d = deps(win)
      await expect(installAgent({ agent: 'codex', source: 'official' }, d)).rejects.toMatchObject({
        code: 'npm_missing_script_available', message: '目标机未找到 npm，请先安装 Node.js',
      })
      await expect(installAgent({ agent: 'claude', source: 'official' }, d)).rejects.toMatchObject({ code: 'npm_missing' })
      expect(d.calls).toEqual([])
    })

    it('用户确认后用系统 PowerShell 运行官方脚本，并验证固定安装位置', async () => {
      const d = deps({ ...win, probe: () => ({ found: true, path: exe, version: '0.172.0' }) })
      await expect(installAgent({ agent: 'codex', source: 'official', method: 'script' }, d))
        .resolves.toEqual({ path: exe, version: '0.172.0', autoResolved: true })
      expect(d.calls).toEqual([[
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://chatgpt.com/codex/install.ps1 | iex',
      ]])
    })

    it('只找到别处的旧程序时不算安装成功', async () => {
      const d = deps({ ...win, probe: ({ path }) => path ? { found: false, path } : { found: true, path: 'C:\\old\\codex.exe' } })
      await expect(installAgent({ agent: 'codex', source: 'official', method: 'script' }, d)).rejects.toMatchObject({ code: 'install_unverified' })
    })

    it('其他 Agent 与其他系统拒绝脚本方式', async () => {
      for (const [agent, overrides] of [['claude', win], ['codex', {}]] as const) {
        const d = deps(overrides)
        await expect(installAgent({ agent, source: 'official', method: 'script' }, d)).rejects.toMatchObject({ code: 'install_unsupported' })
        expect(d.calls).toEqual([])
      }
    })
  })

  it('安装成功但无法运行 --version 时报告未验证', async () => {
    const d = deps({ probe: ({ path }) => ({ found: false, path: path ?? '' }) })
    await expect(installAgent({ agent: 'claude', source: 'official' }, d, () => '/usr/local'))
      .rejects.toMatchObject({ code: 'install_unverified' })
  })
})
