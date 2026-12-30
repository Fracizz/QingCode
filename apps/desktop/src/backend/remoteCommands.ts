// 远端部署命令与输出解析：纯逻辑，不触碰网络/文件，便于单测覆盖转义与容错。

export interface RemoteProbe {
  os: string
  home: string
  arch: string
  nodePath: string
  nodeVersion: string
  sha256sumPath: string
  libc?: string
}

export interface ServerManifest {
  version: string
  runtimeVersion?: string
  /** 构建时间（毫秒）；旧清单没有 */
  builtAt?: number
  sha256: string
}

export interface RuntimeManifest {
  version: string
  targets: Record<string, { version?: string; file: string; sha256: string; archiveSha256?: string }>
}

export interface EnsureResult {
  token: string
  version: string
  pid: number
  started: boolean
  endpoint: string
  /** 旧版 daemon 仍在运行，后续可替换。 */
  stale?: true
  /** 新版启动失败、已恢复旧版的原因。 */
  upgradeFailed?: string
}

/** 旧版 daemon 未能替换时给用户的提示（连接仍可用）。 */
export const STALE_SERVER_NOTICE = '旧版 Server 仍在运行，保持连接时将在空闲后自动更新'

/** 恢复旧版后短期内不会自动重试，不能再提示"空闲后自动更新"。 */
export function staleServerNotice({ upgradeFailed }: Pick<EnsureResult, 'upgradeFailed'>): string {
  return upgradeFailed ? `新版 Server 启动失败，已恢复旧版：${upgradeFailed}` : STALE_SERVER_NOTICE
}

const PROBE_PREFIX = 'QN_'
const TOKEN_PATTERN = /^[0-9a-f]{64}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
export const SSH_NODE_RUNTIME_DIR = '.qingcode-next/runtimes/installed'

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

/** POSIX 单引号包裹，内部单引号用 '\'' 序列断开，避免远端命令注入。 */
export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildProbeCommand(): string {
  const probe = [
    `printf 'QN_OS=%s\\n' "$(uname -s)"`,
    `printf 'QN_HOME=%s\\n' "$HOME"`,
    `printf 'QN_ARCH=%s\\n' "$(uname -m)"`,
    `printf 'QN_SHA256SUM=%s\\n' "$(command -v sha256sum || { command -v shasum >/dev/null && echo 'shasum -a 256'; } || true)"`,
    `for node in "$(command -v node)" "\${VOLTA_HOME:-$HOME/.volta}/bin/node" "$HOME/.local/bin/node" ` +
      `"\${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin/node ` +
      `"\${FNM_DIR:-\${XDG_DATA_HOME:-$HOME/.local/share}/fnm}"/node-versions/*/installation/bin/node ` +
      `/usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node "$HOME/${SSH_NODE_RUNTIME_DIR}/node"; do ` +
      `[ -f "$node" ] && [ -x "$node" ] || continue; ` +
      `version=$("$node" -v 2>/dev/null) || continue; ` +
      `major=\${version#v}; major=\${major%%[.+-]*}; ` +
      `case "$major" in ''|*[!0-9]*) continue ;; esac; ` +
      `[ "$major" -ge 18 ] || continue; ` +
      `printf 'QN_NODE=%s\\nQN_NODE_VER=%s\\n' "$node" "$version"; exit 0; done`,
    `if [ "$(uname -s)" = Linux ]; then case "$(ldd --version 2>&1)" in *musl*) echo QN_LIBC=musl ;; *) printf 'QN_LIBC=%s\\n' "$(getconf GNU_LIBC_VERSION 2>/dev/null || true)" ;; esac; fi`,
  ].join('; ')
  // SSH 默认 shell 可能是 Fish，统一用 POSIX sh 解释探测脚本。
  return `sh -c ${posixQuote(probe)}`
}

export function nodeMajor(version: string): number {
  const match = /^v?(\d+)(?:\.\d+)*(?:[-+].*)?$/.exec(version.trim())
  return match?.[1] ? Number(match[1]) : 0
}

function probeFields(stdout: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(PROBE_PREFIX)) continue
    const separator = line.indexOf('=')
    if (separator < 0) continue
    const key = line.slice(PROBE_PREFIX.length, separator)
    const value = line.slice(separator + 1)
    if (!fields.has(key)) fields.set(key, value)
  }
  return fields
}

export function parseProbe(stdout: string): RemoteProbe {
  const fields = probeFields(stdout)
  const os = fields.get('OS') ?? ''
  const home = fields.get('HOME') ?? ''
  const arch = fields.get('ARCH') ?? ''
  let nodePath = fields.get('NODE') ?? ''
  let nodeVersion = fields.get('NODE_VER') ?? ''
  const sha256sumPath = fields.get('SHA256SUM') ?? ''
  if (!home) throw new Error('无法读取远端 $HOME')
  // 缺 node / 版本过低时留空，由 deployServer 决定推送内置运行时，探测阶段不拒绝。
  if (!nodePath || nodeMajor(nodeVersion) < 18) {
    nodePath = ''
    nodeVersion = ''
  }
  if (!sha256sumPath) throw new Error('远端缺少 sha256sum')
  if (/^(mingw|msys|cygwin|windows)/i.test(os) || /^windows/i.test(os)) {
    throw new Error('远端需要 POSIX 主机')
  }
  const libc = fields.get('LIBC')
  return { os, home, arch, nodePath, nodeVersion, sha256sumPath, ...(libc ? { libc } : {}) }
}

export function serverInstallPath(home: string, version: string, sha256: string): string {
  const root = home.replace(/\/+$/, '')
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, '_')
  return `${root}/.qingcode-next/server/bin/${safeVersion}-${sha256.slice(0, 12)}/qn-server.cjs`
}

export function parentPosixPath(file: string): string {
  const index = file.lastIndexOf('/')
  return index > 0 ? file.slice(0, index) : '/'
}

export function parseManifest(raw: unknown): ServerManifest {
  if (!isRecord(raw) || typeof raw.version !== 'string' || typeof raw.sha256 !== 'string' ||
      !SHA256_PATTERN.test(raw.sha256)) {
    throw new Error('server 包清单无效')
  }
  const { version, runtimeVersion, builtAt, sha256 } = raw
  // 旧清单只有发行版本号，不能用它判断同一版本号下的不同构建。
  const buildId = typeof runtimeVersion === 'string' && runtimeVersion.startsWith(`${version}+`)
    ? runtimeVersion.slice(version.length + 1) : ''
  return {
    version, sha256,
    ...(/^[a-f0-9]{12}$/.test(buildId) ? { runtimeVersion: `${version}+${buildId}` } : {}),
    ...(typeof builtAt === 'number' && Number.isSafeInteger(builtAt) && builtAt > 0 ? { builtAt } : {}),
  }
}

export function buildShaCommand(sha256sumPath: string, file: string, prepareDir?: string): string {
  // macOS 回退的 "shasum -a 256" 带参数，整串引用会被当成单个可执行文件名。
  const tool = sha256sumPath.includes(' ')
    ? sha256sumPath.split(' ').filter(Boolean).map(posixQuote).join(' ')
    : posixQuote(sha256sumPath)
  const sha = `${tool} ${posixQuote(file)} 2>/dev/null || true`
  if (prepareDir === undefined) return sha
  // 与探测一样由 sh 解释复合命令，兼容默认 shell 为 Fish 的目标。
  const prepare = buildMkdirCommand(prepareDir)
  return `sh -c ${posixQuote(`${prepare} && { ${sha}; }`)}`
}

export function buildMkdirCommand(dir: string): string {
  return `mkdir -p ${posixQuote(dir)} && chmod 700 ${posixQuote(dir)}`
}

/** 解压上传的 server 包并就位，输出落盘内容的校验值（格式同 sha256sum）。Node 18 起自带 brotli，不依赖远端工具。 */
function installScript(tmp: string, dest: string): string {
  return [
    "const fs = require('fs')",
    `const tmp = ${JSON.stringify(tmp)}, dest = ${JSON.stringify(dest)}, out = tmp + '.out'`,
    "fs.writeFileSync(out, require('zlib').brotliDecompressSync(fs.readFileSync(tmp)), { mode: 0o600 })",
    'fs.renameSync(out, dest)',
    'fs.unlinkSync(tmp)',
    "console.log(require('crypto').createHash('sha256').update(fs.readFileSync(dest)).digest('hex') + '  qn')",
  ].join('\n')
}

export function buildInstallCommand(nodePath: string, tmp: string, dest: string): string {
  return `${posixQuote(nodePath)} -e ${posixQuote(nodeExpression(installScript(tmp, dest)))}`
}

export type EnsureFlag = '--replace' | '--force-replace' | ''

export function buildEnsureCommand(nodePath: string, script: string, flag: EnsureFlag = '--replace'): string {
  return `${posixQuote(nodePath)} ${posixQuote(script)} ensure${flag ? ` ${flag}` : ''}`
}

export function buildConnectCommand(nodePath: string, script: string): string {
  return `${posixQuote(nodePath)} ${posixQuote(script)} connect --stdio`
}

/** 任意 server 子命令（direct enable/grant 等）；参数逐个引用，不经 shell 拼接。 */
export function buildServerCommand(nodePath: string, script: string, args: readonly string[]): string {
  return [nodePath, script, ...args].map(posixQuote).join(' ')
}

/** server 子命令输出一行 JSON；可能夹带连接码/token，解析失败时不回显原文。 */
export function parseJsonLine(stdout: string): Record<string, unknown> {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    try {
      const value = JSON.parse(text) as unknown
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      // 继续找上一行。
    }
  }
  throw new Error('远端 server 输出无法解析')
}

/** sha256sum 输出第一行形如 "<hash>  <file>"；文件不存在/工具缺失都视为未命中。 */
export function parseRemoteSha(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s/i.exec(line.trimStart())
    if (match?.[1]) return match[1].toLowerCase()
  }
  return null
}

/** ensure 的 stdout 含 token，解析失败时不能把原文写进错误信息或日志。 */
export function parseEnsureResult(stdout: string): EnsureResult {
  for (const line of stdout.split(/\r?\n/)) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const { token, version, pid, started, endpoint, stale, upgradeFailed } = parsed
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) continue
    if (typeof endpoint !== 'string' || endpoint.length === 0) continue
    return {
      token,
      version: typeof version === 'string' ? version : '',
      pid: typeof pid === 'number' ? pid : 0,
      started: started === true,
      endpoint,
      ...(stale === true ? { stale: true as const } : {}),
      ...(typeof upgradeFailed === 'string' && upgradeFailed ? { upgradeFailed: redactToken(upgradeFailed).slice(0, 500) } : {}),
    }
  }
  throw new Error('无法解析远端 daemon 的启动结果')
}

// ---------- 内置 Node 运行时 ----------

/** 远端无 Node 时按平台挑选内置二进制；不支持的平台返回 null。 */
export function runtimeTargetKey(os: string, arch: string): string | null {
  switch (os) {
    case 'Linux':
      if (arch === 'x86_64' || arch === 'amd64') return 'linux-x64'
      if (arch === 'aarch64' || arch === 'arm64') return 'linux-arm64'
      return null
    case 'Darwin':
      if (arch === 'x86_64') return 'darwin-x64'
      if (arch === 'arm64' || arch === 'aarch64') return 'darwin-arm64'
      return null
    default:
      return null
  }
}

export function parseRuntimeManifest(raw: unknown): RuntimeManifest {
  if (!isRecord(raw) || typeof raw.version !== 'string' || !isRecord(raw.targets)) {
    throw new Error('内置 Node 清单无效')
  }
  const targets: RuntimeManifest['targets'] = {}
  for (const [key, value] of Object.entries(raw.targets)) {
    if (!isRecord(value) || typeof value.file !== 'string' || typeof value.sha256 !== 'string' ||
        !SHA256_PATTERN.test(value.sha256)) {
      throw new Error('内置 Node 清单无效')
    }
    const file = value.file
    // 拒绝路径穿越与绝对路径，避免读到 resources 目录之外的文件。
    if (!file || file.includes('..') || file.startsWith('/') || file.startsWith('\\') ||
        /^[A-Za-z]:/.test(file)) {
      throw new Error('内置 Node 清单无效')
    }
    // 兼容旧清单的全局版本，新目标可单独指定版本。
    const entry: RuntimeManifest['targets'][string] = { file, sha256: value.sha256 }
    if (value.version !== undefined) {
      if (typeof value.version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(value.version)) throw new Error('内置 Node 清单无效')
      entry.version = value.version
    }
    if (file.endsWith('.gz') || file.endsWith('.zip')) {
      const archiveSha256 = value.archiveSha256
      if (typeof archiveSha256 !== 'string' || !SHA256_PATTERN.test(archiveSha256)) throw new Error('内置 Node 清单无效')
      entry.archiveSha256 = archiveSha256
    }
    targets[key] = entry
  }
  return { version: raw.version, targets }
}

export function runtimeInstallPath(home: string, sha256: string): string {
  return `${home}/.qingcode-next/runtimes/node-${sha256.slice(0, 16)}/bin/node`
}

export function buildRuntimeSelfTestCommand(nodePath: string): string {
  return `${posixQuote(nodePath)} -e 0 && echo QN_NODE_OK`
}

export function buildRuntimeInstallCommand(tmp: string, dest: string): string {
  return `chmod 755 ${posixQuote(tmp)} && mv -f ${posixQuote(tmp)} ${posixQuote(dest)}`
}

// ---------- Windows 远端 ----------
// 默认 shell 可能是 cmd、PowerShell 或 Git Bash，引号规则互不相同：
// 文件操作一律交给 node 执行，脚本以 base64url 传入，命令行里不出现任何需要按 shell 转义的字符。

function nodeExpression(source: string): string {
  const encoded = Buffer.from(source, 'utf8').toString('base64url')
  return `eval(Buffer.from('${encoded}','base64').toString())`
}

export function powershellCommand(lines: readonly string[]): string {
  const encoded = Buffer.from(lines.join('\n'), 'utf16le').toString('base64')
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`
}

export function powershellLiteral(value: string): string {
  return `'${value.replace(/['‘’]/g, '$&$&')}'`
}

function windowsNodeCommand(nodePath: string, args: readonly string[]): string {
  if (nodePath === 'node') return [nodePath, ...args.map(windowsQuote)].join(' ')
  const argumentsString = args.map((arg) => {
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')
    return `"${escaped}"`
  }).join(' ')
  // connect --stdio 传输二进制帧，子进程必须直接继承 SSH 的输入输出句柄。
  return powershellCommand([
    '$start = New-Object System.Diagnostics.ProcessStartInfo',
    `$start.FileName = ${powershellLiteral(nodePath)}`,
    `$start.Arguments = ${powershellLiteral(argumentsString)}`,
    '$start.UseShellExecute = $false',
    '$process = [System.Diagnostics.Process]::Start($start)',
    '$process.WaitForExit()',
    'exit $process.ExitCode',
  ])
}

function nodeEval(source: string, nodePath = 'node'): string {
  const expression = nodeExpression(source)
  if (nodePath === 'node') return `node -e "${expression}"`
  return windowsNodeCommand(nodePath, ['-e', expression])
}

/** 三种 shell 的双引号内仍会展开的字符直接拒绝，而不是尝试转义。 */
export function windowsQuote(value: string): string {
  if (/["%$`\r\n]/.test(value)) throw new Error('远端路径包含不支持的字符')
  return `"${value}"`
}

const WINDOWS_PROBE = [
  "const os = require('os')",
  "console.log('QN_OS=' + process.platform)",
  "console.log('QN_HOME=' + os.homedir().split(String.fromCharCode(92)).join('/'))",
  "console.log('QN_ARCH=' + process.arch)",
  "console.log('QN_NODE_VER=' + process.version)",
].join('\n')

export function buildWindowsProbeCommand(): string {
  return nodeEval(WINDOWS_PROBE)
}

export function buildWindowsFallbackProbeCommand(): string {
  return powershellCommand([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$paths = @(Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)',
    'foreach ($root in @($env:ProgramW6432, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {',
    "  if ($root) { $paths += Join-Path $root 'nodejs\\node.exe' }",
    '}',
    "if ($env:LOCALAPPDATA) { $paths += Join-Path $env:LOCALAPPDATA 'Programs\\nodejs\\node.exe' }",
    "if ($env:NVM_SYMLINK) { $paths += Join-Path $env:NVM_SYMLINK 'node.exe' }",
    `$paths += Join-Path ([Environment]::GetFolderPath('UserProfile')) '${SSH_NODE_RUNTIME_DIR}/node.exe'`,
    'foreach ($path in ($paths | Select-Object -Unique)) {',
    '  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { continue }',
    '  $version = & $path -v 2>$null',
    "  if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\\d+)\\.' -or [int]$Matches[1] -lt 18) { continue }",
    `  $probe = & $path -e ${powershellLiteral(nodeExpression(WINDOWS_PROBE))} 2>$null`,
    "  if ($LASTEXITCODE -eq 0) { Write-Output $probe; Write-Output ('QN_NODE=' + $path); exit 0 }",
    '}',
    "Write-Output 'QN_OS=win32'",
    "Write-Output ('QN_HOME=' + [Environment]::GetFolderPath('UserProfile').Replace('\\', '/'))",
    '$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }',
    "Write-Output ('QN_ARCH=' + $arch)",
    'exit 0',
  ])
}

/** POSIX 探测在 cmd / PowerShell 下没有输出，在 Git Bash 下 uname 为 MINGW*：两者都要改走 Windows 分支。 */
export function isPosixProbe(stdout: string): boolean {
  const os = probeFields(stdout).get('OS') ?? ''
  return /^[A-Za-z][\w.-]*$/.test(os) && !/^(mingw|msys|cygwin|windows)/i.test(os)
}

export function parseWindowsProbe(stdout: string): RemoteProbe {
  const fields = probeFields(stdout)
  const home = fields.get('HOME') ?? ''
  const nodeVersion = fields.get('NODE_VER') ?? ''
  if (fields.get('OS') !== 'win32') throw new Error('无法识别远端系统')
  const supported = nodeMajor(nodeVersion) >= 18
  if (!home && supported) throw new Error('无法读取远端用户目录')
  return {
    os: 'Windows', home, arch: fields.get('ARCH') ?? '', sha256sumPath: '',
    nodePath: supported ? fields.get('NODE') || 'node' : '',
    nodeVersion: supported ? nodeVersion : '',
  }
}

/** 输出格式与 sha256sum 一致，复用 parseRemoteSha；文件不存在时无输出。 */
export function buildWindowsShaCommand(file: string, nodePath?: string, prepareDir?: string): string {
  return nodeEval([
    "const fs = require('fs')",
    ...(prepareDir === undefined ? [] : [`fs.mkdirSync(${JSON.stringify(prepareDir)}, { recursive: true })`]),
    `const file = ${JSON.stringify(file)}`,
    "if (fs.existsSync(file)) console.log(require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex') + '  qn')",
  ].join('\n'), nodePath)
}

export function buildWindowsInstallCommand(tmp: string, dest: string, nodePath?: string): string {
  return nodeEval(installScript(tmp, dest), nodePath)
}

export function buildWindowsEnsureCommand(script: string, nodePath = 'node', flag: EnsureFlag = '--replace'): string {
  return nodePath === 'node'
    ? `node ${windowsQuote(script)} ensure${flag ? ` ${flag}` : ''}`
    : windowsNodeCommand(nodePath, flag ? [script, 'ensure', flag] : [script, 'ensure'])
}

export function buildWindowsConnectCommand(script: string, nodePath = 'node'): string {
  return nodePath === 'node'
    ? `node ${windowsQuote(script)} connect --stdio`
    : windowsNodeCommand(nodePath, [script, 'connect', '--stdio'])
}

export function buildWindowsServerCommand(script: string, args: readonly string[], nodePath = 'node'): string {
  return windowsNodeCommand(nodePath, [script, ...args])
}

/** Win32-OpenSSH 的 sftp-server 用 /C:/... 表示盘符路径。 */
export function windowsSftpPath(path: string): string {
  return /^[A-Za-z]:\//.test(path) ? `/${path}` : path
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 远端 stderr / spawn 输出可能夹带 token，落日志前统一打码。 */
export function redactToken(text: string): string {
  return text.replace(/[0-9a-f]{64}/gi, '***').slice(0, 2048).trim()
}

// Read only the existing IPC endpoint. The authenticated welcome, not the pid file,
// decides whether the process is usable. Never invoke ensure on the fast path.
export function runningServerCommands(probe: RemoteProbe): { probe: string; bridge: string } {
  const run = (source: string) => probe.os === 'Windows'
    ? nodeEval(source, probe.nodePath)
    : `${posixQuote(probe.nodePath)} -e ${posixQuote(nodeExpression(source))}`
  const paths = [
    "const fs = require('fs'), path = require('path'), home = require('os').homedir()",
    "const win = process.platform === 'win32'",
    "let root = win ? path.join(process.env.LOCALAPPDATA || path.join(home,'AppData','Local'),'qingcode-next','server') : path.join(home,'.qingcode-next','server')",
    "const recovery = win && fs.existsSync(path.join(root,'.qn-recovery'))",
    "if (recovery) root = path.join(root,'.qn-recovery')",
    "const dir = path.join(root,'run')",
    "const user = (process.env.USERNAME || process.env.USER || 'user').replace(/[^A-Za-z0-9._-]/g,'_')",
    "const suffix = recovery ? '-' + require('crypto').createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,8) : ''",
    "const endpoint = win ? " + JSON.stringify('\\\\.\\pipe\\qingcode-next-') + " + user + suffix : path.join(dir,'daemon.sock')",
  ].join('\n')
  return {
    probe: run([paths,
      "const {pid,version} = JSON.parse(fs.readFileSync(path.join(dir,'daemon.json'),'utf8'))",
      "if (!Number.isSafeInteger(pid) || pid < 1) process.exit(1)",
      'process.kill(pid,0)',
      "const token = fs.readFileSync(path.join(dir,'token'),'utf8').trim()",
      'console.log(JSON.stringify({pid,version,token,endpoint,started:false}))',
    ].join('\n')),
    bridge: run([paths,
      "const socket = require('net').createConnection({path:endpoint})",
      "socket.on('error',()=>process.exit(1)).on('close',()=>process.stdin.destroy())",
      "process.stdout.on('error',()=>socket.destroy())",
      'process.stdin.pipe(socket).pipe(process.stdout)',
    ].join('\n')),
  }
}
