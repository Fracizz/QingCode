import { describe, expect, it } from 'vitest'
import { companionNodeDir, extendDaemonPath, nodeInstallDirs, npmGlobalBin, withCompanionNode, type NodePathFs } from './nodePath'

const SCRIPT = '#!/usr/bin/env node\n'

/** files：路径 → 内容；links：符号链接 → 真实路径 */
function fakeFs(files: Record<string, string>, links: Record<string, string> = {}): NodePathFs {
  const target = (file: string): string => links[file] ?? file
  return {
    isExecutable: (file) => target(file) in files,
    list: (dir) => [...new Set(Object.keys(files).filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1).split('/')[0]!))],
    realpath: target,
    head: (file) => files[target(file)] ?? '',
  }
}

const SSH_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const NVM = '/home/u/.nvm/versions/node'

describe('nodeInstallDirs', () => {
  it('常规目录在前，随后是 daemon 的 Node，再到 nvm 新版本优先', () => {
    const files = fakeFs({
      '/home/u/.local/ui-node/v22/bin/node': '', [`${NVM}/v9.1.0/bin/node`]: '', [`${NVM}/v25.9.0/bin/node`]: '',
      [`${NVM}/v18.0.0/bin/npm`]: SCRIPT, '/home/u/.local/share/fnm/node-versions/v20.1.0/installation/bin/node': '',
    })
    expect(nodeInstallDirs({ home: '/home/u', env: {}, execPath: '/home/u/.local/ui-node/v22/bin/node' }, files)).toEqual([
      '/home/u/.local/bin', '/usr/local/bin', '/home/u/.npm-global/bin',
      '/home/u/.local/ui-node/v22/bin', `${NVM}/v25.9.0/bin`, `${NVM}/v9.1.0/bin`,
      '/home/u/.local/share/fnm/node-versions/v20.1.0/installation/bin',
    ])
  })

  it.each(['node-0123456789abcdef/bin', 'installed'])('私有 %s 不参与开发环境，新装 nvm 后用户版本可用', (suffix) => {
    const dir = `/home/u/.qingcode-next/runtimes/${suffix}`
    const input = { home: '/home/u', execPath: `${dir}/node` }
    const installed = { [input.execPath]: '', [`${dir}/pi`]: SCRIPT }
    const files = fakeFs(installed)
    const env = { PATH: SSH_PATH }
    extendDaemonPath(env, 'linux', input, files)
    expect(env.PATH).not.toContain('runtimes')
    expect(companionNodeDir(`${dir}/pi`, env.PATH, 'linux', files)).toBeUndefined()
    const user = `${NVM}/v23.0.0/bin`
    installed[`${user}/node`] = ''
    extendDaemonPath(env, 'linux', input, files)
    expect(env.PATH).toBe(`${SSH_PATH}:/home/u/.local/bin:/home/u/.npm-global/bin:${user}`)
    const chosen = { PATH: `/project/bin:${SSH_PATH}` }
    extendDaemonPath(chosen, 'linux', input, files)
    expect(chosen.PATH.startsWith('/project/bin:')).toBe(true)
    expect(chosen.PATH).not.toContain('runtimes')
  })

  it('Electron 以 node 模式运行时不把程序目录当成 Node 目录', () => {
    expect(nodeInstallDirs({ home: '/home/u', env: {}, execPath: '/opt/QingCode/qingcode' }, fakeFs({})))
      .toEqual(['/home/u/.local/bin', '/usr/local/bin', '/home/u/.npm-global/bin'])
  })
})

describe('extendDaemonPath 与 withCompanionNode', () => {
  const nodeBin = '/srv/a/ui-node/v22/bin'
  const pkg = '/srv/a/ui-node/v22/lib/node_modules/@openai/codex/bin/codex.js'
  const files = fakeFs(
    { [`${nodeBin}/node`]: '', [pkg]: SCRIPT, '/home/u/.local/bin/claude': '\x7fELF', '/usr/bin/node': '', '/usr/bin/pi': SCRIPT },
    { [`${nodeBin}/codex`]: pkg, '/home/u/bin/codex': pkg },
  )

  it('追加在用户 PATH 之后且不重复，Windows 不处理', () => {
    const env: NodeJS.ProcessEnv = { PATH: SSH_PATH }
    const input = { home: '/home/u', execPath: `${nodeBin}/node` }
    extendDaemonPath(env, 'linux', input, files)
    expect(env.PATH).toBe(`${SSH_PATH}:/home/u/.local/bin:/home/u/.npm-global/bin:${nodeBin}`)
    const before = env.PATH
    extendDaemonPath(env, 'linux', input, files)
    expect(env.PATH).toBe(before)
    const win: NodeJS.ProcessEnv = { PATH: 'C:\\x' }
    extendDaemonPath(win, 'win32', input, files)
    expect(win.PATH).toBe('C:\\x')
  })

  it('补进来的目录里的脚本把配套 node 放到最前', () => {
    const env = withCompanionNode({ PATH: `${SSH_PATH}:${nodeBin}` }, `${nodeBin}/codex`, 'linux', files)
    expect(env.PATH).toBe(`${nodeBin}:${SSH_PATH}`)
  })

  it('链接到别处的脚本按 npm 前缀找 node', () => {
    expect(companionNodeDir('/home/u/bin/codex', SSH_PATH, 'linux', files)).toBe(nodeBin)
    expect(npmGlobalBin(pkg)).toBe(nodeBin)
    expect(npmGlobalBin('/home/u/.local/share/claude/versions/2.1.267')).toBeUndefined()
  })

  it('原生程序、用户 PATH 里已有的目录、裸名字与 Windows 保持原环境', () => {
    const env = { PATH: SSH_PATH }
    expect(withCompanionNode(env, '/home/u/.local/bin/claude', 'linux', files)).toBe(env)
    expect(withCompanionNode(env, '/usr/bin/pi', 'linux', files)).toBe(env)
    expect(withCompanionNode(env, 'codex', 'linux', files)).toBe(env)
    expect(withCompanionNode(env, `${nodeBin}/codex`, 'win32', files)).toBe(env)
  })
})
