import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { LocalSshHost, LocalSshHosts } from '../shared/backendApi'

// 读取本机 ~/.ssh 里已有的主机与默认密钥，供新建连接时选用。
// 只检查私钥是否存在，不读取内容；不调用 `ssh -G`，避免触发配置里的 Match exec。

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']
const MAX_INCLUDE_DEPTH = 8

/** conditions 为嵌套的 Host 模式组，全部命中才生效（Include 可以写在 Host 段内）。 */
type Directive = { conditions: string[][]; key: string; value: string }

const readText = (path: string) => readFile(path, 'utf8').catch(() => '')
const isFile = (path: string) => stat(path).then((info) => info.isFile(), () => false)

function splitWords(value: string): string[] {
  const words: string[] = []
  for (const match of value.matchAll(/"([^"]*)"|(\S+)/g)) {
    // 未加引号的 # 起为行尾注释。
    if (match[2]?.startsWith('#')) break
    words.push(match[1] ?? match[2] ?? '')
  }
  return words
}

function wildcard(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${source}$`, 'i')
}

function matchesHost(patterns: string[], alias: string): boolean {
  let matched = false
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (wildcard(pattern.slice(1)).test(alias)) return false
    } else if (wildcard(pattern).test(alias)) {
      matched = true
    }
  }
  return matched
}

function expandHome(path: string, home: string): string {
  return path.replace(/^(?:~|%d|\$\{HOME\})(?=[\\/]|$)/, () => home)
}

/** Include 支持文件名部分的通配符，相对路径以 ~/.ssh 为基准。 */
async function includedFiles(pattern: string, home: string): Promise<string[]> {
  const expanded = expandHome(pattern, home)
  const path = isAbsolute(expanded) ? expanded : join(home, '.ssh', expanded)
  if (!/[*?]/.test(basename(path))) return [path]
  const names = await readdir(dirname(path)).catch(() => [])
  const matcher = wildcard(basename(path))
  return names.filter((name) => matcher.test(name)).sort().map((name) => join(dirname(path), name))
}

async function readDirectives(path: string, home: string, outer: string[][] = [], depth = 0): Promise<Directive[]> {
  const directives: Directive[] = []
  let conditions = outer
  for (const raw of (await readText(path)).replace(/^﻿/, '').split(/\r?\n/)) {
    const match = /^\s*([a-z]\w*)(?:\s*=\s*|\s+)(.+?)\s*$/i.exec(raw)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const value = match[2]!
    if (key === 'host') {
      conditions = [...outer, splitWords(value)]
    } else if (key === 'match') {
      // Match 依赖运行时条件，仅 `Match all` 可以静态判断，其余整段忽略。
      conditions = [...outer, splitWords(value).join(' ').toLowerCase() === 'all' ? ['*'] : []]
    } else if (key === 'include') {
      if (depth >= MAX_INCLUDE_DEPTH) continue
      for (const pattern of splitWords(value)) {
        for (const file of await includedFiles(pattern, home)) {
          directives.push(...await readDirectives(file, home, conditions, depth + 1))
        }
      }
      continue
    }
    directives.push({ conditions, key, value })
  }
  return directives
}

/** 第三方工具常在 known_hosts 里留下哈希、通配符或标记行，这些都无法还原成可连接的地址。 */
export function parseKnownHosts(text: string): { host: string; port: number }[] {
  const found = new Map<string, { host: string; port: number }>()
  for (const line of text.split(/\r?\n/)) {
    const first = line.trim().split(/\s+/)[0]?.split(',')[0] ?? ''
    if (!first || /^[#@|]/.test(first) || /[*?!]/.test(first)) continue
    const bracket = /^\[(.+)\]:(\d+)$/.exec(first)
    const host = bracket?.[1] ?? first
    const port = Number(bracket?.[2] ?? 22)
    if (port >= 1 && port <= 65535) found.set(`${host}\n${port}`, { host, port })
  }
  return [...found.values()]
}

export async function readLocalSshHosts(home = homedir(), localUser = userInfo().username): Promise<LocalSshHosts> {
  const sshDir = join(home, '.ssh')
  let defaultKeyPath: string | undefined
  for (const name of DEFAULT_KEYS) {
    if (await isFile(join(sshDir, name))) {
      defaultKeyPath = join(sshDir, name)
      break
    }
  }

  const directives = await readDirectives(join(sshDir, 'config'), home)
  const aliases = new Set(directives.filter((item) => item.key === 'host')
    .flatMap((item) => splitWords(item.value)).filter((alias) => !/[*?!]/.test(alias)))
  const hosts: LocalSshHost[] = []
  for (const alias of aliases) {
    const active = directives.filter((item) => item.conditions.every((patterns) => matchesHost(patterns, alias)))
    // OpenSSH 规则：同一选项以最先命中的值为准，IdentityFile 可以累加。
    const first = (key: string) => {
      const value = active.find((item) => item.key === key)?.value
      return value === undefined ? undefined : splitWords(value)[0]
    }
    const host = (first('hostname') ?? alias).replace(/%h/g, () => alias)
    const port = Number(first('port') ?? 22)
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    const username = first('user') ?? localUser
    let keyPath: string | undefined
    for (const { value } of active.filter((item) => item.key === 'identityfile')) {
      const tokens: Record<string, string> = { '%d': home, '%h': host, '%n': alias, '%p': String(port), '%r': username, '%u': localUser, '%%': '%' }
      const file = expandHome(splitWords(value)[0] ?? '', home).replace(/%[dhnpru%]/g, (token) => tokens[token] ?? token)
      // 指向 .pub 表示私钥在 ssh-agent 里。
      if (!file || file.toLowerCase().endsWith('.pub')) continue
      const path = resolve(home, file)
      if (await isFile(path)) {
        keyPath = path
        break
      }
    }
    const usesIdentity = active.some((item) => item.key === 'identityfile')
    if (!keyPath && !usesIdentity) keyPath = defaultKeyPath
    const proxied = ['proxyjump', 'proxycommand'].some((key) => {
      const value = first(key)
      return value !== undefined && value.toLowerCase() !== 'none'
    })
    hosts.push({ source: 'config', name: alias, host, port, username, ...(keyPath ? { keyPath } : {}), ...(proxied ? { proxied } : {}) })
  }

  // known_hosts 只说明连过，没有用户名；有默认密钥时才可能免密。
  if (defaultKeyPath) {
    const configured = new Set(hosts.map((item) => `${item.host}\n${item.port}`))
    for (const { host, port } of parseKnownHosts(await readText(join(sshDir, 'known_hosts')))) {
      if (!configured.has(`${host}\n${port}`)) hosts.push({ source: 'known', name: host, host, port, keyPath: defaultKeyPath })
    }
  }
  return { hosts, ...(defaultKeyPath ? { defaultKeyPath } : {}) }
}
