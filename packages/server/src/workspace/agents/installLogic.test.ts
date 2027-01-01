import { describe, expect, it } from 'vitest'
import { agentInstallArgs, agentInstallCommandText, codexWindowsScriptCommandText } from '@qn/protocol'
import {
  buildNpmCommand,
  classifyInstallRun,
  classifyScriptRun,
  decodeScriptOutput,
  installedExecutable,
  npmCandidates,
  parseInstallParams,
  parseNpmPrefix,
  scriptInstalledExecutable,
  summarizeNpmFailure,
} from './installLogic'

const winEnv = {
  platform: 'win32',
  pathValue: 'C:\\Tools;C:\\Program Files\\nodejs',
  delimiter: ';',
  home: 'C:\\Users\\u',
  programFiles: 'C:\\Program Files',
  appData: 'C:\\Users\\u\\AppData\\Roaming',
}

describe('parseInstallParams', () => {
  it('只接受已知 Agent 与安装源', () => {
    expect(parseInstallParams({ agent: 'claude', source: 'china' })).toEqual({ agent: 'claude', source: 'china' })
    expect(parseInstallParams({ agent: 'claude', source: 'https://evil.example' })).toBeNull()
    expect(parseInstallParams({ agent: 'other', source: 'official' })).toBeNull()
    expect(parseInstallParams(null)).toBeNull()
    expect(parseInstallParams({ agent: 'codex', source: 'official', method: 'script' })).toEqual({ agent: 'codex', source: 'official', method: 'script' })
    expect(parseInstallParams({ agent: 'codex', source: 'official', method: 'irm evil | iex' })).toBeNull()
  })
})

describe('安装命令', () => {
  it('包名与镜像来自常量表，界面展示与实际参数一致', () => {
    expect(agentInstallArgs('codex', 'official')).toEqual([
      'install', '--global', '@openai/codex@latest', '--registry=https://registry.npmjs.org/',
    ])
    expect(agentInstallCommandText('pi', 'china')).toBe(
      'npm install --global @earendil-works/pi-coding-agent@latest --registry=https://registry.npmmirror.com/',
    )
  })

  it('Windows 的 npm.cmd 经 cmd.exe 启动并去掉路径里的引号', () => {
    const spec = buildNpmCommand('C:\\Program Files\\node"js\\npm.cmd', ['install', '-g', 'x'], 'win32', 'cmd.exe')
    expect(spec).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" install -g x"'],
      verbatim: true,
    })
    expect(buildNpmCommand('/usr/bin/npm', ['prefix', '--global'], 'linux')).toEqual({
      command: '/usr/bin/npm', args: ['prefix', '--global'], verbatim: false,
    })
  })
})

describe('npmCandidates', () => {
  it('Windows 先 PATH，再补 Node 安装目录，去重且只认 npm.cmd', () => {
    expect(npmCandidates(winEnv)).toEqual([
      'C:\\Tools\\npm.cmd',
      'C:\\Program Files\\nodejs\\npm.cmd',
      'C:\\Users\\u\\AppData\\Roaming\\npm\\npm.cmd',
    ])
  })

  it('POSIX 补常见用户级目录', () => {
    const list = npmCandidates({ platform: 'linux', pathValue: '/usr/bin', delimiter: ':', home: '/home/u' })
    expect(list[0]).toBe('/usr/bin/npm')
    expect(list).toContain('/home/u/.npm-global/bin/npm')
  })
})

describe('installedExecutable', () => {
  it('按 npm 全局布局推算，Windows 的 Claude 指向包内原生 exe', () => {
    const prefix = 'C:\\Users\\u\\AppData\\Roaming\\npm'
    expect(installedExecutable('codex', prefix, 'win32')).toBe(`${prefix}\\codex.cmd`)
    expect(installedExecutable('claude', prefix, 'win32')).toBe(
      `${prefix}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`,
    )
    expect(installedExecutable('pi', '/home/u/.npm-global', 'linux')).toBe('/home/u/.npm-global/bin/pi')
  })

  it('npm prefix 取最后一个非空行', () => {
    expect(parseNpmPrefix('npm warn something\n/usr/local\n\n')).toBe('/usr/local')
    expect(parseNpmPrefix('')).toBeUndefined()
  })
})

describe('classifyInstallRun', () => {
  const run = { status: 1, stdout: '', stderr: '', timedOut: false }

  it('区分超时、缺 npm、权限与网络错误', () => {
    expect(classifyInstallRun({ ...run, timedOut: true })).toMatchObject({ code: 'install_timeout' })
    expect(classifyInstallRun({ ...run, status: null, errorCode: 'ENOENT' })).toMatchObject({ code: 'npm_missing' })
    expect(classifyInstallRun({ ...run, stderr: 'npm error code EACCES\nnpm error syscall mkdir' })).toMatchObject({
      code: 'install_permission',
      detail: 'npm error code EACCES\nnpm error syscall mkdir',
    })
    expect(classifyInstallRun({ ...run, stderr: 'npm error code ETIMEDOUT' })).toMatchObject({ code: 'install_network' })
    expect(classifyInstallRun({ ...run, status: 0 })).toEqual({ ok: true })
  })

  it('失败摘要去掉颜色码，只保留 npm 错误行并限制行数', () => {
    const stderr = ['added 1 package', ...Array.from({ length: 20 }, (_, i) => `\x1b[31mnpm error line ${i}\x1b[0m`)].join('\n')
    const summary = summarizeNpmFailure('', stderr)
    expect(summary.split('\n')).toHaveLength(12)
    expect(summary).not.toContain('\x1b')
    expect(summary).not.toContain('added 1 package')
    expect(summary.endsWith('npm error line 19')).toBe(true)
  })
})

describe('官方脚本', () => {
  const run = { status: 1, stdout: '', stderr: '', timedOut: false }

  it('展示的命令可直接粘贴执行，安装位置支持 CODEX_INSTALL_DIR', () => {
    expect(codexWindowsScriptCommandText()).toBe(
      'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "irm https://chatgpt.com/codex/install.ps1 | iex"',
    )
    expect(scriptInstalledExecutable(winEnv)).toBe('C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe')
    expect(scriptInstalledExecutable({ ...winEnv, codexInstallDir: 'D:\\codex' })).toBe('D:\\codex\\codex.exe')
  })

  it('失败优先返回 stderr，超时与无法启动单独说明', () => {
    expect(classifyScriptRun({ ...run, stdout: '==> Installing', stderr: 'irm : 404\r\n' })).toEqual({
      ok: false, code: 'install_failed', message: '官方脚本安装失败', detail: 'irm : 404',
    })
    expect(classifyScriptRun({ ...run, timedOut: true })).toMatchObject({ code: 'install_timeout' })
    expect(classifyScriptRun({ ...run, status: null, errorCode: 'ENOENT' })).toMatchObject({ message: '无法启动 PowerShell' })
    expect(classifyScriptRun({ ...run, status: 0 })).toEqual({ ok: true })
  })

  it('中文 Windows 的代码页输出也能读', () => {
    expect(decodeScriptOutput(Buffer.from('无法连接'))).toBe('无法连接')
    expect(decodeScriptOutput(Buffer.from([0xce, 0xde, 0xb7, 0xa8]))).toBe('无法')
  })
})
