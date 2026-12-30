import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { copyFile, link, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { transferScratch } from './transferScratch'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, createGunzip } from 'node:zlib'
import type { Client } from 'ssh2'
import { sshNodeInstallHint } from '../shared/sshNodeInstall'
import {
  buildConnectCommand,
  buildEnsureCommand,
  buildProbeCommand,
  buildServerCommand,
  buildShaCommand,
  buildInstallCommand,
  buildWindowsConnectCommand,
  buildWindowsEnsureCommand,
  buildWindowsFallbackProbeCommand,
  buildWindowsProbeCommand,
  buildWindowsServerCommand,
  buildWindowsShaCommand,
  buildWindowsInstallCommand,
  formatSize,
  isPosixProbe,
  parentPosixPath,
  parseEnsureResult,
  parseManifest,
  parseProbe,
  parseRemoteSha,
  parseWindowsProbe,
  serverInstallPath,
  type EnsureFlag,
  type EnsureResult,
  type RemoteProbe,
  type ServerManifest,
  windowsSftpPath,
} from './remoteCommands'
import { findRuntimeCandidate, runtimeFile, type RuntimeCandidate } from './sshRuntimeAssets'
import { runtimeCommands, runtimeFailure } from './sshRuntimeCommands'
import { execChecked, execCommand, sftpUpload } from './sshTransport'

/** 覆盖新版无响应（25 秒）后再恢复旧版（25 秒）的最长过程。 */
export const ENSURE_TIMEOUT_MS = 90_000

interface ServerBundle {
  path: string
  size: number
  sha256: string
  version: string
}

export function readServerManifest(resourcesPath: string): ServerManifest {
  return parseManifest(JSON.parse(readFileSync(join(resourcesPath, 'server', 'qn-server.json'), 'utf8')) as unknown)
}

const bundleReads = new Map<string, Promise<ServerBundle>>()

function readServerBundle(resourcesPath: string): Promise<ServerBundle> {
  const pending = bundleReads.get(resourcesPath)
  if (pending) return pending
  const path = join(resourcesPath, 'server', 'qn-server.cjs')
  const task = (async () => {
    const manifest = readServerManifest(resourcesPath)
    const bytes = await readFile(path)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    // 并发部署共享当次校验，下次连接仍可读到新构建的包。
    if (sha256 !== manifest.sha256) throw new Error('本地 server 包校验失败，已取消部署')
    return { path, size: bytes.byteLength, sha256, version: manifest.version }
  })().finally(() => bundleReads.delete(resourcesPath))
  bundleReads.set(resourcesPath, task)
  return task
}

const NODE_REQUIRED = '远端未找到可运行的 Node.js 18 或更高版本。'

const compress = promisify(brotliCompress)
/** 质量 9 在 0.5 秒内把约 4 MB 的包压到 0.8 MB；更高质量要多花数秒，慢网上省不回来。 */
const BUNDLE_QUALITY = 9
const PROGRESS_INTERVAL_MS = 1000

/** 上传并按秒报告进度。进度同时用来延长连接时限，慢网下只要还在传就不会被中断。 */
async function uploadWithProgress(
  client: Client, localPath: string, remotePath: string, onProgress: (percent: number) => void, label?: string,
): Promise<void> {
  let reportedAt = 0
  await sftpUpload(client, localPath, remotePath, label, (sent, total) => {
    const now = Date.now()
    if (now - reportedAt < PROGRESS_INTERVAL_MS || sent >= total) return
    reportedAt = now
    onProgress(Math.floor(sent / total * 100))
  })
}

/** 先查远端内容哈希，命中时不需要电脑缓存或网络。只把绝对路径交给内部命令。 */
async function installRuntimeNode(
  client: Client, onState: DeployState, probe: RemoteProbe, asset: RuntimeCandidate, userData: string, signal?: AbortSignal,
): Promise<string> {
  const commands = runtimeCommands(probe, asset, randomUUID())
  const run = (command: string) => execChecked(client, command, 90_000, signal)
  const test = async (command: string) => {
    const result = await execCommand(client, command, undefined, signal)
    if (result.code !== 0 || !result.stdout.includes('QN_NODE_OK')) throw new Error(runtimeFailure(result.stderr))
  }
  if (parseRemoteSha((await run(commands.probe)).stdout) === asset.sha256) {
    await test(commands.check)
    return commands.path
  }
  let local: string | undefined
  try {
    const { stdout } = await run(commands.preflight)
    if (stdout.includes('QN_SPACE')) throw new Error('远端磁盘可用空间不足，无法准备 Node 运行时')
    if (stdout.includes('QN_NOEXEC')) throw new Error('远端运行时目录无法执行程序，请检查权限或 noexec 挂载')
    if (stdout.includes('QN_NO_TAR')) throw new Error('远端缺少 tar，无法解压 Node 运行时')
    let file = await runtimeFile(asset, userData, onState, signal)
    if (asset.url && file === join(userData, 'runtime-downloads', asset.file)) {
      // 部署期间持有独立目录项，清理缓存不影响正在解压或上传的文件。
      local = await transferScratch('runtime', userData)
      const pinned = join(local, 'node-download')
      await link(file, pinned).catch(() => copyFile(file, pinned))
      file = pinned
    }
    let unpack = Boolean(asset.archiveSha256)
    if (unpack && stdout.includes('QN_NO_GZIP')) {
      // 极简系统没有 gzip 时，在电脑解压内置单文件后走原有上传路径。
      local ??= await transferScratch('runtime', userData)
      const raw = join(local, 'node')
      await pipeline(createReadStream(file), createGunzip(), createWriteStream(raw, { mode: 0o600 }), { signal })
      file = raw
      unpack = false
    }
    const label = formatSize((await stat(file)).size)
    signal?.throwIfAborted()
    onState(`上传 Node 运行时（${label}）`)
    await uploadWithProgress(client, file, unpack ? commands.upload : commands.rawUpload,
      (percent) => onState(`上传 Node 运行时（${label}，${percent}%）`), '上传 Node 运行时失败')
    onState('校验远端 Node 运行时')
    if (unpack) {
      if (parseRemoteSha((await run(commands.archiveHash)).stdout) !== asset.archiveSha256) {
        throw new Error('远端 Node.js 文件校验失败')
      }
      await run(commands.unpack)
    }
    if (parseRemoteSha((await run(commands.verify)).stdout) !== asset.sha256) {
      throw new Error('远端 Node.js 文件校验失败')
    }
    await test(commands.test)
    await run(commands.commit)
    return commands.path
  } finally {
    if (local) await rm(local, { recursive: true, force: true }).catch(() => undefined)
    if (!signal?.aborted) await execChecked(client, commands.cleanup, 5000).catch(() => undefined)
  }
}

export interface Deployed {
  connectCommand: string
  idleReplaceCommand: string
  ensure: EnsureResult
  /** 远端 POSIX 时为 true：daemon 监听 unix socket，可走 streamlocal 转发 */
  posix: boolean
  serverCommand(args: readonly string[]): string
}

/** 两类远端只有命令与 SFTP 路径写法不同，部署流程共用。 */
interface RemoteCommandSet {
  sha(file: string, prepareDir?: string): string
  install(tmp: string, dest: string): string
  ensure(script: string, flag: EnsureFlag): string
  connect(script: string): string
  server(script: string, args: readonly string[]): string
  sftpPath(path: string): string
}

function commandsFor(probe: RemoteProbe): RemoteCommandSet {
  if (probe.os === 'Windows') {
    const { nodePath } = probe
    return {
      sha: (file, prepareDir) => buildWindowsShaCommand(file, nodePath, prepareDir),
      install: (tmp, dest) => buildWindowsInstallCommand(tmp, dest, nodePath),
      ensure: (script, flag) => buildWindowsEnsureCommand(script, nodePath, flag),
      connect: (script) => buildWindowsConnectCommand(script, nodePath),
      server: (script, args) => buildWindowsServerCommand(script, args, nodePath),
      sftpPath: windowsSftpPath,
    }
  }
  return {
    sha: (file, prepareDir) => buildShaCommand(probe.sha256sumPath, file, prepareDir),
    install: (tmp, dest) => buildInstallCommand(probe.nodePath, tmp, dest),
    ensure: (script, flag) => buildEnsureCommand(probe.nodePath, script, flag),
    connect: (script) => buildConnectCommand(probe.nodePath, script),
    server: (script, args) => buildServerCommand(probe.nodePath, script, args),
    sftpPath: (path) => path,
  }
}

export async function probeRemote(client: Client, signal?: AbortSignal): Promise<RemoteProbe> {
  // 不用 execChecked：Windows 的 cmd / PowerShell 跑 POSIX 探测会以非零码退出。
  const posix = await execCommand(client, buildProbeCommand(), undefined, signal)
  if (isPosixProbe(posix.stdout)) return parseProbe(posix.stdout)
  const windows = await execCommand(client, buildWindowsProbeCommand(), undefined, signal)
  if (windows.code === 0) {
    try {
      const probe = parseWindowsProbe(windows.stdout)
      if (probe.nodePath) return probe
    } catch {
      // PATH 里的程序可能只返回了提示，仍需用 PowerShell 确认远端系统。
    }
  }
  const fallback = await execCommand(client, buildWindowsFallbackProbeCommand(), undefined, signal)
  if (fallback.code === 0) return parseWindowsProbe(fallback.stdout)
  throw new Error('无法识别远端系统')
}

export async function probeRemoteRuntime(client: Client, resourcesPath: string, signal?: AbortSignal): Promise<{
  probe: RemoteProbe
  bundled: RuntimeCandidate | null
}> {
  const probe = await probeRemote(client, signal)
  if (probe.nodePath) return { probe, bundled: null }
  const glibc = /^glibc 2\.(\d+)/.exec(probe.libc ?? '')
  if (glibc && Number(glibc[1]) < 28) throw sshNodeInstallHint(probe.os, '远端系统库版本过低，无法运行 QingCode 专用 Node')
  const bundled = await findRuntimeCandidate(resourcesPath, probe)
  if (!bundled) throw sshNodeInstallHint(probe.os, NODE_REQUIRED)
  return { probe, bundled }
}

type DeployState = (detail: string) => void

export async function deployServer(
  client: Client, onState: DeployState, resourcesPath: string, userData: string, flag: EnsureFlag = '', signal?: AbortSignal,
): Promise<Deployed> {
  onState('检测远端环境')
  const [bundle, { probe, bundled }] = await Promise.all([
    readServerBundle(resourcesPath),
    probeRemoteRuntime(client, resourcesPath, signal),
  ])
  signal?.throwIfAborted()
  // 内置运行时必须在 commandsFor 之前确定：ensure/connect/server 都要用新 node。
  if (bundled) {
    try {
      probe.nodePath = await installRuntimeNode(client, onState, probe, bundled, userData, signal)
      probe.nodeVersion = bundled.version
    } catch (cause) {
      signal?.throwIfAborted()
      throw sshNodeInstallHint(probe.os, cause instanceof Error ? cause.message : NODE_REQUIRED)
    }
  }
  const commands = commandsFor(probe)

  const script = serverInstallPath(probe.home, bundle.version, bundle.sha256)
  const dir = parentPosixPath(script)
  let remoteSha = parseRemoteSha((await execChecked(client, commands.sha(script, dir), undefined, signal)).stdout)
  if (remoteSha !== bundle.sha256) {
    const packed = await compress(await readFile(bundle.path), { params: {
      [constants.BROTLI_PARAM_QUALITY]: BUNDLE_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: bundle.size,
    } })
    signal?.throwIfAborted()
    const label = formatSize(packed.byteLength)
    onState(`上传 server（${label}）`)
    const tmp = `${dir}/.qn-server.cjs.tmp-${randomUUID()}`
    const local = await transferScratch('server', userData)
    try {
      const file = join(local, 'qn-server.cjs.br')
      await writeFile(file, packed)
      await uploadWithProgress(client, file, commands.sftpPath(tmp), (percent) => onState(`上传 server（${label}，${percent}%）`))
    } finally {
      await rm(local, { recursive: true, force: true }).catch(() => undefined)
    }
    remoteSha = parseRemoteSha((await execChecked(client, commands.install(tmp, script), undefined, signal)).stdout)
    if (remoteSha !== bundle.sha256) throw new Error('远端 server 校验失败，已拒绝启动')
  }

  signal?.throwIfAborted()
  onState(flag === '--force-replace' ? '正在强制更新 Server' : '启动 daemon')
  const ensured = await execChecked(client, commands.ensure(script, flag), ENSURE_TIMEOUT_MS)
  return {
    connectCommand: commands.connect(script),
    idleReplaceCommand: commands.ensure(script, '--replace'),
    ensure: parseEnsureResult(ensured.stdout),
    posix: probe.os !== 'Windows',
    serverCommand: (args) => commands.server(script, args),
  }
}
