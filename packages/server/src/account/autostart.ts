// 节点开机自启：启动脚本固定放在 <stateDir>/node，系统里只登记对脚本的引用。
// 脚本执行 ensure，按当前程序路径重写，升级后不会失效。全部使用用户级机制，不需要管理员权限。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type CommandResult = { code: number; stdout: string }
/** 系统访问集中在这里，测试注入假的执行器，避免在开发机真的登记自启。 */
export type AutostartHost = {
  platform: NodeJS.Platform
  home: string
  env: NodeJS.ProcessEnv
  run(command: string, args: readonly string[], input?: string): Promise<CommandResult>
}

export type AutostartTarget = {
  stateDir: string
  customStateDir: boolean
  program: string
  script: string
  electronAsNode: boolean
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
/** Run 项的命令行上限。 */
const RUN_VALUE_LIMIT = 260
const COMMAND_TIMEOUT_MS = 15_000

export function autostartSupported(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'linux' || platform === 'darwin'
}

export function defaultAutostartHost(): AutostartHost {
  return {
    platform: process.platform,
    home: os.homedir(),
    env: process.env,
    run: (command, args, input) => new Promise((resolve) => {
      const child = spawn(command, [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: COMMAND_TIMEOUT_MS })
      let stdout = ''
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8')
      })
      child.stdin.on('error', () => undefined)
      child.on('error', () => resolve({ code: -1, stdout: '' }))
      child.on('close', (code) => resolve({ code: code ?? -1, stdout }))
      child.stdin.end(input ?? '')
    }),
  }
}

/** 默认状态目录用固定名称；自定义目录带摘要，多个实例互不覆盖。 */
function instanceSuffix(target: AutostartTarget, platform: NodeJS.Platform): string {
  if (!target.customStateDir) return ''
  const key = platform === 'win32' ? target.stateDir.toLowerCase() : target.stateDir
  return createHash('sha256').update(key).digest('hex').slice(0, 8)
}

const windows = (platform: NodeJS.Platform): boolean => platform === 'win32'

export function autostartScriptPath(target: AutostartTarget, platform: NodeJS.Platform): string {
  const join = windows(platform) ? path.win32.join : path.posix.join
  return join(target.stateDir, 'node', windows(platform) ? 'autostart.ps1' : 'autostart.sh')
}

const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const psQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`

export function autostartScript(target: AutostartTarget, platform: NodeJS.Platform): string {
  // ensure 的输出含本机 token，一律丢弃。
  if (windows(platform)) {
    return '\uFEFF' + [
      ...(target.electronAsNode ? [`$env:ELECTRON_RUN_AS_NODE = '1'`] : []),
      `& ${psQuote(target.program)} ${psQuote(target.script)} ensure --state-dir ${psQuote(target.stateDir)} | Out-Null`,
      '',
    ].join('\r\n')
  }
  return [
    '#!/bin/sh',
    ...(target.electronAsNode ? ['ELECTRON_RUN_AS_NODE=1', 'export ELECTRON_RUN_AS_NODE'] : []),
    `exec ${shQuote(target.program)} ${shQuote(target.script)} ensure --state-dir ${shQuote(target.stateDir)} >/dev/null 2>&1`,
    '',
  ].join('\n')
}

export function writeAutostartScript(target: AutostartTarget, platform: NodeJS.Platform = process.platform): string {
  const file = autostartScriptPath(target, platform)
  // 测试里平台可能与本机不同，按本机规则落盘。
  const local = path.join(target.stateDir, 'node', path.basename(file))
  fs.mkdirSync(path.dirname(local), { recursive: true, mode: 0o700 })
  const tmp = `${local}.${process.pid}.tmp`
  fs.writeFileSync(tmp, autostartScript(target, platform), { encoding: 'utf8', mode: 0o700 })
  fs.renameSync(tmp, local)
  return file
}

function paths(host: AutostartHost, target: AutostartTarget) {
  const suffix = instanceSuffix(target, host.platform)
  const config = host.env.XDG_CONFIG_HOME || path.join(host.home, '.config')
  const unitName = `qingcode-next-node${suffix ? `-${suffix}` : ''}.service`
  const label = `com.qingcode.next.node${suffix ? `.${suffix}` : ''}`
  return {
    runValue: `QingCodeNextNode${suffix ? `-${suffix}` : ''}`,
    unitName,
    unit: path.join(config, 'systemd', 'user', unitName),
    label,
    plist: path.join(host.home, 'Library', 'LaunchAgents', `${label}.plist`),
    marker: `# qingcode-next-node${suffix ? `:${suffix}` : ''}`,
  }
}

const reg = (host: AutostartHost): string =>
  host.env.SystemRoot ? path.win32.join(host.env.SystemRoot, 'System32', 'reg.exe') : 'reg.exe'

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

/** systemd 的引号串里反斜杠、引号、百分号和美元号都有含义。 */
const unitQuote = (value: string): string =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`
const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

async function crontabLines(host: AutostartHost): Promise<string[] | null> {
  const current = await host.run('crontab', ['-l'])
  if (current.code === -1) return null
  // 没有任何任务时 crontab -l 返回非零，按空表处理。
  return current.code === 0 ? current.stdout.split('\n').filter((line, index, all) => line !== '' || index < all.length - 1) : []
}

async function installLinux(host: AutostartHost, target: AutostartTarget, script: string): Promise<string | undefined> {
  const names = paths(host, target)
  if ((await host.run('systemctl', ['--user', 'show-environment'])).code === 0) {
    writeFile(names.unit, [
      '[Unit]',
      'Description=QingCode Next node',
      '',
      '[Service]',
      'Type=oneshot',
      // ensure 拉起 daemon 后即退出，不能连带结束 daemon。
      'RemainAfterExit=yes',
      'KillMode=process',
      `ExecStart=/bin/sh ${unitQuote(script)}`,
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'))
    await host.run('systemctl', ['--user', 'daemon-reload'])
    if ((await host.run('systemctl', ['--user', 'enable', names.unitName])).code !== 0) {
      throw new Error('无法启用 systemd 用户服务')
    }
    return (await host.run('loginctl', ['enable-linger'])).code === 0
      ? undefined : '未能开启 linger，节点要在用户登录后才会自启'
  }
  const lines = await crontabLines(host)
  if (!lines) throw new Error('没有可用的 systemd 用户服务或 crontab，无法设置开机自启')
  const entry = `@reboot /bin/sh ${shQuote(script).replaceAll('%', '\\%')} ${names.marker}`
  const next = [...lines.filter((line) => !line.endsWith(names.marker)), entry, ''].join('\n')
  if ((await host.run('crontab', ['-'], next)).code !== 0) throw new Error('无法写入 crontab')
  return undefined
}

async function removeLinux(host: AutostartHost, target: AutostartTarget): Promise<void> {
  const names = paths(host, target)
  if (fs.existsSync(names.unit)) {
    await host.run('systemctl', ['--user', 'disable', names.unitName])
    fs.rmSync(names.unit, { force: true })
    await host.run('systemctl', ['--user', 'daemon-reload'])
  }
  const lines = await crontabLines(host)
  if (!lines?.some((line) => line.endsWith(names.marker))) return
  const next = [...lines.filter((line) => !line.endsWith(names.marker)), ''].join('\n')
  if ((await host.run('crontab', ['-'], next)).code !== 0) throw new Error('无法写入 crontab')
}

/** 失败时抛出可直接展示的原因；已登记但有限制时返回提示。两者都不影响节点启用。 */
export async function installAutostart(host: AutostartHost, target: AutostartTarget): Promise<string | undefined> {
  if (!autostartSupported(host.platform)) throw new Error('这台电脑的系统不支持开机自启')
  const script = writeAutostartScript(target, host.platform)
  const names = paths(host, target)
  if (host.platform === 'linux') return installLinux(host, target, script)
  if (host.platform === 'darwin') {
    writeFile(names.plist, [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>Label</key><string>${xml(names.label)}</string>`,
      `<key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(script)}</string></array>`,
      '<key>RunAtLoad</key><true/>',
      '<key>AbandonProcessGroup</key><true/>',
      '</dict></plist>',
      '',
    ].join('\n'))
    return undefined
  }
  const command = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${script}"`
  if (command.length > RUN_VALUE_LIMIT) throw new Error('状态目录路径过长，无法设置开机自启')
  const result = await host.run(reg(host), ['add', RUN_KEY, '/v', names.runValue, '/t', 'REG_SZ', '/d', command, '/f'])
  if (result.code !== 0) throw new Error('无法写入开机启动项')
  return undefined
}

export async function removeAutostart(host: AutostartHost, target: AutostartTarget): Promise<void> {
  const names = paths(host, target)
  if (host.platform === 'linux') return removeLinux(host, target)
  if (host.platform === 'darwin') {
    fs.rmSync(names.plist, { force: true })
    return
  }
  if (host.platform !== 'win32') return
  if ((await host.run(reg(host), ['query', RUN_KEY, '/v', names.runValue])).code !== 0) return
  if ((await host.run(reg(host), ['delete', RUN_KEY, '/v', names.runValue, '/f'])).code !== 0) {
    throw new Error('无法移除开机启动项')
  }
}
