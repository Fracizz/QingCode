import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  autostartScript, installAutostart, removeAutostart, type AutostartHost, type AutostartTarget,
} from './autostart'

let root: string
let target: AutostartTarget

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-autostart-'))
  target = { stateDir: root, customStateDir: true, program: "/opt/it's/node", script: '/opt/qn-server.cjs', electronAsNode: true }
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

/** 假执行器：记录命令，不触碰本机的启动项。 */
function host(platform: NodeJS.Platform, codes: Record<string, number> = {}, crontab = '') {
  const calls: string[] = []
  const state = { crontab }
  const value: AutostartHost = {
    platform, home: path.join(root, 'home'), env: {},
    async run(command, args, input) {
      const line = [command, ...args].join(' ')
      calls.push(line)
      if (line === 'crontab -') state.crontab = input ?? ''
      const key = Object.keys(codes).find((item) => line.includes(item))
      return { code: key ? codes[key]! : 0, stdout: line === 'crontab -l' ? state.crontab : '' }
    },
  }
  return { value, calls, state }
}

describe('节点开机自启', () => {
  it('脚本执行 ensure 并丢弃含 token 的输出', () => {
    const shell = autostartScript(target, 'linux')
    expect(shell).toContain("'/opt/it'\\''s/node' '/opt/qn-server.cjs' ensure --state-dir")
    expect(shell).toContain('>/dev/null 2>&1')
    expect(shell).toContain('ELECTRON_RUN_AS_NODE=1')
    const powershell = autostartScript(target, 'win32')
    expect(powershell).toContain("& '/opt/it''s/node'")
    expect(powershell).toContain('| Out-Null')
  })

  it('Windows 写用户级 Run 项', async () => {
    const fake = host('win32')
    await installAutostart(fake.value, { ...target, stateDir: root })
    expect(fake.calls[0]).toContain('add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v QingCodeNextNode-')
    expect(fake.calls[0]).toContain('-WindowStyle Hidden')
    await removeAutostart(fake.value, target)
    expect(fake.calls.at(-1)).toContain('delete HKCU')
  })

  it('Linux 优先 systemd 用户服务，linger 失败只给提示', async () => {
    const fake = host('linux', { 'enable-linger': 1 })
    expect(await installAutostart(fake.value, target)).toContain('linger')
    expect(fake.calls.some((line) => line.startsWith('systemctl --user enable qingcode-next-node-'))).toBe(true)
    await removeAutostart(fake.value, target)
    expect(fake.calls.some((line) => line.startsWith('systemctl --user disable'))).toBe(true)
  })

  it('没有 systemd 时用 crontab，且保留其他任务', async () => {
    const fake = host('linux', { 'show-environment': 1 }, '0 * * * * backup\n')
    expect(await installAutostart(fake.value, target)).toBeUndefined()
    await installAutostart(fake.value, target)
    expect(fake.state.crontab.match(/@reboot/g)).toHaveLength(1)
    await removeAutostart(fake.value, target)
    expect(fake.state.crontab).toBe('0 * * * * backup\n')
  })

  it('macOS 写 LaunchAgent', async () => {
    const fake = host('darwin')
    await installAutostart(fake.value, target)
    const agents = path.join(root, 'home', 'Library', 'LaunchAgents')
    expect(fs.readdirSync(agents)).toHaveLength(1)
    await removeAutostart(fake.value, target)
    expect(fs.readdirSync(agents)).toHaveLength(0)
    expect(fake.calls).toEqual([])
  })
})
