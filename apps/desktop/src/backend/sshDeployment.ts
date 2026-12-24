import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'
import type { Client } from 'ssh2'
import { sshNodeInstallHint } from '../shared/sshNodeInstall'
import {
  buildConnectCommand,
  buildEnsureCommand,
  buildProbeCommand,
  buildServerCommand,
  buildShaCommand,
  buildInstallCommand,
  buildRuntimeInstallCommand,
  buildRuntimeSelfTestCommand,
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
  parseRuntimeManifest,
  parseWindowsProbe,
  runtimeInstallPath,
  runtimeTargetKey,
  serverInstallPath,
  type EnsureFlag,
  type EnsureResult,
  type RemoteProbe,
  type RuntimeManifest,
  type ServerManifest,
  windowsSftpPath,
} from './remoteCommands'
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

interface RuntimeCandidate {
  version: string
  file: string
  sha256: string
}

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

/** 清单不存在时返回 null，让调用方退回「需要 Node ≥ 18」的原有提示。 */
async function readRuntimeManifest(directory: string): Promise<RuntimeManifest | null> {
  let raw: string
  try {
    raw = await readFile(join(directory, 'manifest.json'), 'utf8')
  } catch (cause) {
    if ((cause as { code?: string }).code === 'ENOENT') return null
    throw cause
  }
  return parseRuntimeManifest(JSON.parse(raw) as unknown)
}

async function findRuntimeCandidate(
  resourcesPath: string,
  os: string,
  arch: string
): Promise<RuntimeCandidate | null> {
  const key = runtimeTargetKey(os, arch)
  if (!key) return null
  // 开发时运行时随 server 构建，安装包将它放在独立的资源目录。
  for (const directory of [join(resourcesPath, 'node-runtime'), join(resourcesPath, 'server', 'node-runtime')]) {
    const manifest = await readRuntimeManifest(directory)
    const entry = manifest?.targets[key]
    if (!manifest || !entry) continue
    const file = join(directory, entry.file)
    const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info?.isFile()) return { version: manifest.version, file, sha256: entry.sha256 }
  }
  return null
}

/** 推送内置 Node 到内容寻址目录并自检能否执行；返回供后续命令使用的 node 路径与版本。 */
async function installRuntimeNode(
  client: Client,
  onState: (detail: string) => void,
  probe: RemoteProbe,
  candidate: RuntimeCandidate,
): Promise<{ nodePath: string; nodeVersion: string }> {
  const localPath = candidate.file
  const sha256 = candidate.sha256
  const nodePath = runtimeInstallPath(probe.home, sha256)
  const dir = parentPosixPath(nodePath)
  const shaCommand = buildShaCommand(probe.sha256sumPath, nodePath)
  let remoteSha = parseRemoteSha((await execChecked(client, buildShaCommand(probe.sha256sumPath, nodePath, dir))).stdout)
  if (remoteSha !== sha256) {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(localPath)) {
      hash.update(chunk)
      size += chunk.length
    }
    if (hash.digest('hex') !== sha256) throw new Error('内置 Node 校验失败，已取消部署')
    const label = formatSize(size)
    onState(`上传 Node 运行时（${label}）`)
    const tmp = `${dir}/.node.tmp-${randomUUID()}`
    await uploadWithProgress(client, localPath, tmp,
      (percent) => onState(`上传 Node 运行时（${label}，${percent}%）`), '上传 Node 运行时失败')
    await execChecked(client, buildRuntimeInstallCommand(tmp, nodePath))
    remoteSha = parseRemoteSha((await execChecked(client, shaCommand)).stdout)
    if (remoteSha !== sha256) throw new Error('内置 Node 校验失败，已取消部署')
  }

  const selfTest = await execCommand(client, buildRuntimeSelfTestCommand(nodePath))
  if (!selfTest.stdout.includes('QN_NODE_OK')) {
    throw sshNodeInstallHint(probe.os, '远端无法执行内置 Node（目录可能挂载为 noexec）')
  }
  return { nodePath, nodeVersion: candidate.version }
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

export async function probeRemoteRuntime(client: Client, resourcesPath: string): Promise<{
  probe: RemoteProbe
  bundled: RuntimeCandidate | null
}> {
  const probe = await probeRemote(client)
  if (probe.nodePath) return { probe, bundled: null }
  const bundled = await findRuntimeCandidate(resourcesPath, probe.os, probe.arch)
  if (!bundled) throw sshNodeInstallHint(probe.os, NODE_REQUIRED)
  return { probe, bundled }
}

type DeployState = (detail: string) => void

export async function deployServer(
  client: Client, onState: DeployState, resourcesPath: string, flag: EnsureFlag = '', signal?: AbortSignal,
): Promise<Deployed> {
  onState('检测远端环境')
  const [bundle, { probe, bundled }] = await Promise.all([
    readServerBundle(resourcesPath),
    probeRemoteRuntime(client, resourcesPath),
  ])
  signal?.throwIfAborted()
  // 内置运行时必须在 commandsFor 之前确定：ensure/connect/server 都要用新 node。
  if (bundled) {
    const runtime = await installRuntimeNode(client, onState, probe, bundled)
    probe.nodePath = runtime.nodePath
    probe.nodeVersion = runtime.nodeVersion
  }
  const commands = commandsFor(probe)

  const script = serverInstallPath(probe.home, bundle.version, bundle.sha256)
  const dir = parentPosixPath(script)
  let remoteSha = parseRemoteSha((await execChecked(client, commands.sha(script, dir))).stdout)
  if (remoteSha !== bundle.sha256) {
    const packed = await compress(await readFile(bundle.path), { params: {
      [constants.BROTLI_PARAM_QUALITY]: BUNDLE_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: bundle.size,
    } })
    signal?.throwIfAborted()
    const label = formatSize(packed.byteLength)
    onState(`上传 server（${label}）`)
    const tmp = `${dir}/.qn-server.cjs.tmp-${randomUUID()}`
    const local = await mkdtemp(join(tmpdir(), 'qn-server-'))
    try {
      const file = join(local, 'qn-server.cjs.br')
      await writeFile(file, packed)
      await uploadWithProgress(client, file, commands.sftpPath(tmp), (percent) => onState(`上传 server（${label}，${percent}%）`))
    } finally {
      await rm(local, { recursive: true, force: true }).catch(() => undefined)
    }
    remoteSha = parseRemoteSha((await execChecked(client, commands.install(tmp, script))).stdout)
    if (remoteSha !== bundle.sha256) throw new Error('远端 server 校验失败，已拒绝启动')
  }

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
