import { describe, expect, it } from 'vitest'
import { agentInstallCommandText } from '@qn/protocol'
import {
  compareVersions,
  detectInstallMethod,
  isEntryFresh,
  isNewerVersion,
  parseCacheFile,
  parseNpmViewVersion,
  parseRegistryLatest,
  parseUpdatesParams,
  registryLatestUrl,
} from './updatesLogic'

describe('parseUpdatesParams', () => {
  it('缺省 official，路径只收字符串', () => {
    expect(parseUpdatesParams(undefined)).toEqual({ source: 'official', paths: {} })
    expect(parseUpdatesParams({ source: 'china', claudePath: ' /x/claude ', codexPath: '' })).toEqual({
      source: 'china',
      paths: { claude: '/x/claude' },
    })
  })

  it('非法安装源、路径类型、测试钩子写法都拒绝', () => {
    expect(parseUpdatesParams({ source: 'https://evil.example' })).toBeNull()
    expect(parseUpdatesParams({ piPath: 3 })).toBeNull()
    expect(parseUpdatesParams({ piPath: '["node","fake.js"]' })).toBeNull()
    expect(parseUpdatesParams({ codexPath: 'a\0b' })).toBeNull()
  })
})

describe('版本比较', () => {
  it('按数值而非字典序比较', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1)
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1)
  })

  it('预发布版本低于同核心的正式版，后缀按标识逐段比较', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(1)
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBe(-1)
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1)
    expect(compareVersions('1.0.0-rc.1', '1.0.0-beta.9')).toBe(1)
  })

  it('接受 v 前缀、缺补丁位与构建元数据，非法值返回 null', () => {
    expect(compareVersions('v1.2', '1.2.0+build5')).toBe(0)
    expect(compareVersions('latest', '1.0.0')).toBeNull()
    expect(compareVersions('1.0.0', '')).toBeNull()
    expect(compareVersions('1.0.0-', '1.0.0')).toBeNull()
  })

  it('isNewerVersion 对非法值不提示', () => {
    expect(isNewerVersion('0.173.0', '0.172.0')).toBe(true)
    expect(isNewerVersion('0.172.0', '0.172.0')).toBe(false)
    expect(isNewerVersion('0.172.0', '0.173.0-alpha.1')).toBe(false)
    expect(isNewerVersion('abc', '0.172.0')).toBe(false)
    expect(isNewerVersion('0.173.0', 'unknown')).toBe(false)
  })
})

describe('registry 响应解析', () => {
  it('npm view 输出取最后一个合法版本行，忽略警告', () => {
    expect(parseNpmViewVersion('npm warn something\n0.172.0\n')).toBe('0.172.0')
    expect(parseNpmViewVersion('npm error 404\n')).toBeUndefined()
    expect(parseNpmViewVersion('')).toBeUndefined()
  })

  it('/latest 响应读取 version 字段', () => {
    expect(parseRegistryLatest('{"name":"x","version":"2.1.331"}')).toBe('2.1.331')
    expect(parseRegistryLatest('{"version":"nope"}')).toBeUndefined()
    expect(parseRegistryLatest('<html>')).toBeUndefined()
    expect(parseRegistryLatest('[]')).toBeUndefined()
  })

  it('作用域包的 / 编码为 %2F，不重复拼斜杠', () => {
    expect(registryLatestUrl('https://registry.npmjs.org/', '@openai/codex')).toBe('https://registry.npmjs.org/@openai%2Fcodex/latest')
    expect(registryLatestUrl('https://registry.npmmirror.com', '@openai/codex')).toBe('https://registry.npmmirror.com/@openai%2Fcodex/latest')
  })
})

describe('detectInstallMethod', () => {
  const posix = { platform: 'linux', home: '/home/me', source: 'official' as const }

  it('npm 包目录下的真实路径归 npm，命令与 agent.install 一致', () => {
    const result = detectInstallMethod({
      ...posix,
      agent: 'codex',
      executable: '/usr/local/bin/codex',
      realPath: '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
    })
    expect(result).toEqual({ method: 'npm', command: agentInstallCommandText('codex', 'official'), runnable: true })
  })

  it('~/.local/bin/claude 指向 npm 包时仍归 npm，china 源写进命令', () => {
    const result = detectInstallMethod({
      ...posix,
      source: 'china',
      agent: 'claude',
      executable: '/home/me/.local/bin/claude',
      realPath: '/home/me/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    })
    expect(result.method).toBe('npm')
    expect(result.command).toContain('registry.npmmirror.com')
  })

  it('位于 npm 全局前缀下归 npm（Windows 的 .cmd 垫片）', () => {
    const result = detectInstallMethod({
      platform: 'win32',
      home: 'C:\\Users\\u',
      source: 'official',
      agent: 'codex',
      executable: 'C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd',
      realPath: 'C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd',
      npmPrefix: 'c:\\users\\u\\appdata\\roaming\\npm',
    })
    expect(result.method).toBe('npm')
  })

  it('POSIX 上 npm 前缀 bin 里的普通文件不归 npm（独立安装的 codex，npm 升级会 EEXIST）', () => {
    const result = detectInstallMethod({
      ...posix,
      agent: 'codex',
      installed: '0.173.0',
      executable: '/usr/local/bin/codex',
      realPath: '/usr/local/bin/codex',
      npmPrefix: '/usr/local',
    })
    expect(result).toEqual({ method: 'unknown' })
    expect(detectInstallMethod({
      ...posix,
      agent: 'codex',
      executable: '/usr/local/bin/codex',
      realPath: '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
      npmPrefix: '/usr/local',
    }).method).toBe('npm')
  })

  it('前缀只按目录边界匹配，不误伤同名前缀目录', () => {
    const result = detectInstallMethod({
      ...posix,
      agent: 'pi',
      executable: '/usr/local2/bin/pi',
      realPath: '/usr/local2/bin/pi',
      npmPrefix: '/usr/local',
    })
    expect(result.method).toBe('unknown')
  })

  it('Claude 原生安装器：符号链接到 versions 目录', () => {
    const result = detectInstallMethod({
      ...posix,
      agent: 'claude',
      executable: '/home/me/.local/bin/claude',
      realPath: '/home/me/.local/share/claude/versions/2.1.331',
    })
    expect(result).toEqual({ method: 'native', command: 'claude update', runnable: true })
  })

  it('Claude 原生安装器：Windows %USERPROFILE%\\.local\\bin\\claude.exe', () => {
    const result = detectInstallMethod({
      platform: 'win32',
      home: 'C:\\Users\\U',
      source: 'official',
      agent: 'claude',
      executable: 'C:\\Users\\u\\.local\\bin\\claude.exe',
      realPath: 'C:\\Users\\u\\.local\\bin\\claude.exe',
    })
    expect(result.method).toBe('native')
  })

  it('其他 Agent 位于 ~/.local/bin 不算 native', () => {
    expect(detectInstallMethod({
      ...posix, agent: 'codex', executable: '/home/me/.local/bin/codex', realPath: '/home/me/.local/bin/codex',
    })).toEqual({ method: 'unknown' })
  })

  it('Homebrew：codex 与 claude 是 cask，pi 无法确认包名', () => {
    expect(detectInstallMethod({
      ...posix, agent: 'codex', executable: '/opt/homebrew/bin/codex',
      realPath: '/opt/homebrew/Caskroom/codex/0.172.0/codex-aarch64-apple-darwin',
    })).toEqual({ method: 'brew', command: 'brew upgrade --cask codex' })
    expect(detectInstallMethod({
      ...posix, agent: 'claude', executable: '/home/linuxbrew/.linuxbrew/bin/claude',
      realPath: '/home/linuxbrew/.linuxbrew/Caskroom/claude-code/2.1.331/claude',
    })).toEqual({ method: 'brew', command: 'brew upgrade --cask claude-code' })
    expect(detectInstallMethod({
      ...posix, agent: 'pi', executable: '/opt/homebrew/bin/pi', realPath: '/opt/homebrew/Cellar/pi/1.0.0/bin/pi',
    })).toEqual({ method: 'unknown' })
  })

  it('官方独立安装的 codex 在 0.126.0 起可用 codex update', () => {
    const base = {
      ...posix, agent: 'codex' as const, executable: '/home/me/.local/bin/codex',
      realPath: '/home/me/.codex/packages/standalone/releases/0.173.0-x86_64-unknown-linux-musl/bin/codex',
    }
    expect(detectInstallMethod({ ...base, installed: '0.126.0' })).toEqual({ method: 'unknown', command: 'codex update', runnable: true })
    expect(detectInstallMethod({ ...base, installed: '0.172.0' }).runnable).toBe(true)
    expect(detectInstallMethod({ ...base, installed: '0.125.9' })).toEqual({ method: 'unknown' })
    expect(detectInstallMethod(base)).toEqual({ method: 'unknown' })
    // 自定义 CODEX_HOME
    expect(detectInstallMethod({
      ...posix, agent: 'codex', installed: '0.173.0', codexHome: '/data/codex',
      executable: '/usr/local/bin/codex', realPath: '/data/codex/packages/standalone/releases/0.173.0/bin/codex',
    }).runnable).toBe(true)
    // Windows：可见目录是指向 current\bin 的 junction
    const win = { platform: 'win32', home: 'C:\\Users\\u', source: 'official' as const, agent: 'codex' as const, installed: '0.173.0' }
    expect(detectInstallMethod({
      ...win,
      executable: 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
      realPath: 'C:\\Users\\U\\.codex\\packages\\standalone\\releases\\0.173.0-x86_64-pc-windows-msvc\\bin\\codex.exe',
    }).command).toBe('codex update')
    expect(detectInstallMethod({
      ...win,
      executable: 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
      realPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
    }).command).toBe('codex update')
    // brew 只展示命令，不可直接执行。
    expect(detectInstallMethod({
      ...posix, agent: 'codex', executable: '/opt/homebrew/bin/codex', installed: '0.172.0',
      realPath: '/opt/homebrew/Caskroom/codex/0.172.0/codex',
    }).runnable).toBeUndefined()
  })

  it('手工解压到其他目录的 codex 不给 codex update（官方命令无法识别安装方式）', () => {
    expect(detectInstallMethod({
      ...posix, agent: 'codex', installed: '0.173.0',
      executable: '/usr/local/bin/codex', realPath: '/opt/codex/bin/codex',
    })).toEqual({ method: 'unknown' })
  })

  it('其他位置归 unknown 且不给命令', () => {
    const result = detectInstallMethod({ ...posix, agent: 'codex', executable: '/opt/tools/codex', realPath: '/opt/tools/codex' })
    expect(result).toEqual({ method: 'unknown' })
  })
})

describe('缓存有效期', () => {
  const now = 1_000_000_000_000
  const HOUR = 60 * 60 * 1000

  it('成功 24 小时内有效，失败只有 1 小时', () => {
    expect(isEntryFresh({ checkedAt: now - 23 * HOUR, latest: '1.0.0' }, now)).toBe(true)
    expect(isEntryFresh({ checkedAt: now - 25 * HOUR, latest: '1.0.0' }, now)).toBe(false)
    expect(isEntryFresh({ checkedAt: now - 30 * 60 * 1000, error: '查询超时' }, now)).toBe(true)
    expect(isEntryFresh({ checkedAt: now - 2 * HOUR, error: '查询超时' }, now)).toBe(false)
  })

  it('时钟回拨超过 5 分钟视为过期', () => {
    expect(isEntryFresh({ checkedAt: now + 60 * 1000, latest: '1.0.0' }, now)).toBe(true)
    expect(isEntryFresh({ checkedAt: now + HOUR, latest: '1.0.0' }, now)).toBe(false)
  })

  it('缓存文件坏数据被丢弃', () => {
    expect(parseCacheFile('not json')).toEqual({})
    expect(parseCacheFile(JSON.stringify({ entries: {
      'codex|r': { checkedAt: 5, latest: '1.2.3' },
      'claude|r': { checkedAt: 6, error: '查询超时' },
      'pi|r': { checkedAt: 7, latest: 'bad' },
      'x|r': { latest: '1.0.0' },
    } }))).toEqual({
      'codex|r': { checkedAt: 5, latest: '1.2.3' },
      'claude|r': { checkedAt: 6, error: '查询超时' },
    })
  })
})
