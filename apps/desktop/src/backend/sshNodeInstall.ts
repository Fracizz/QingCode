import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import type { SshNodeInstallPhase, TargetProbe } from '../shared/backendApi'
import {
  buildMkdirCommand, buildRuntimeInstallCommand, buildShaCommand, parseRemoteSha,
  posixQuote, powershellCommand, powershellLiteral, runtimeTargetKey, SSH_NODE_RUNTIME_DIR, windowsSftpPath,
  type RemoteProbe,
} from './remoteCommands'
import { probeRemote } from './sshDeployment'
import { dialTarget, execChecked, uploadSshNodeFile } from './sshTransport'
import type { SshTestContext } from './types'

const releaseUrl = 'https://nodejs.org/download/release'
const ltsMajor = 24
const transferTimeoutMs = 5 * 60_000
const maxDownloadBytes = 128 * 1024 * 1024

function downloadPlatform({ os, arch }: RemoteProbe): string | null {
  if (os !== 'Windows') return runtimeTargetKey(os, arch)
  switch (arch.toLowerCase()) {
    case 'amd64':
    case 'x64':
      return 'win-x64'
    case 'arm64':
      return 'win-arm64'
    default:
      return null
  }
}

export function selectNodeRelease(checksums: string, platform: string) {
  const entries = new Map<string, string>()
  for (const line of checksums.split(/\r?\n/)) {
    const [, sha256, file] = /^([0-9a-f]{64})\s+(\S+)$/i.exec(line) ?? []
    if (sha256 && file) entries.set(file, sha256.toLowerCase())
  }
  const windows = platform.startsWith('win-')
  const suffix = `-${platform}.${windows ? 'zip' : 'tar.gz'}`
  const versionPattern = new RegExp(`^v${ltsMajor}\\.\\d+\\.\\d+$`)
  for (const name of entries.keys()) {
    if (!name.startsWith('node-') || !name.endsWith(suffix)) continue
    const version = name.slice('node-'.length, -suffix.length)
    if (!versionPattern.test(version)) continue
    const file = windows ? `${platform}/node.exe` : name
    const sha256 = entries.get(file)
    if (sha256) return { version, file, sha256 }
  }
  throw new Error('Node.js 官网未提供适用于此主机的运行时')
}

async function request(url: string, signal: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { signal, redirect: 'error' })
    if (response.ok) return response
    await response.body?.cancel()
  } catch {
    signal.throwIfAborted()
  }
  throw new Error('无法从 Node.js 官网下载，请检查电脑的网络连接')
}

async function downloadFile(url: string, file: string, expectedHash: string, signal: AbortSignal): Promise<void> {
  const response = await request(url, signal)
  if (!response.body) throw new Error('Node.js 下载内容为空')
  const hash = createHash('sha256')
  let bytes = 0
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (bytes > maxDownloadBytes) {
        done(new Error('Node.js 下载文件超过大小限制'))
        return
      }
      hash.update(chunk)
      done(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), verify, createWriteStream(file, { mode: 0o600 }), { signal })
  if (hash.digest('hex') !== expectedHash) throw new Error('Node.js 下载文件校验失败')
}

function remoteInstall(probe: RemoteProbe, platform: string, version: string) {
  const dir = `${probe.home}/${SSH_NODE_RUNTIME_DIR}`
  const temporary = `${dir}/.node-${randomUUID()}`
  if (probe.os === 'Windows') {
    const upload = `${temporary}.exe`
    const source = powershellLiteral(upload)
    const destination = powershellLiteral(`${dir}/node.exe`)
    const command = (...lines: string[]) => powershellCommand(["$ErrorActionPreference = 'Stop'", ...lines])
    return {
      upload: windowsSftpPath(upload),
      prepare: command(`[IO.Directory]::CreateDirectory(${powershellLiteral(dir)}) | Out-Null`),
      checksum: command(`(Get-FileHash -Algorithm SHA256 -LiteralPath ${source}).Hash + '  node'`),
      verify: command(`& ${source} -e 0`, 'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
        `& ${source} --version`, 'exit $LASTEXITCODE'),
      commit: command(
        `if ([IO.File]::Exists(${destination})) { [IO.File]::Replace(${source}, ${destination}, $null) }`,
        `else { [IO.File]::Move(${source}, ${destination}) }`,
      ),
      cleanup: command(`Remove-Item -LiteralPath ${source} -Force -ErrorAction SilentlyContinue`),
    }
  }
  const upload = `${temporary}.tar.gz`
  const executable = posixQuote(temporary)
  const entry = posixQuote(`node-${version}-${platform}/bin/node`)
  return {
    upload,
    prepare: buildMkdirCommand(dir),
    checksum: buildShaCommand(probe.sha256sumPath, upload),
    verify: `tar -xOzf ${posixQuote(upload)} ${entry} > ${executable} && chmod 700 ${executable} && ${executable} -e 0 && ${executable} --version`,
    commit: buildRuntimeInstallCommand(temporary, `${dir}/node`),
    cleanup: `rm -f ${posixQuote(upload)} ${executable}`,
  }
}

export async function installSshNode(
  context: SshTestContext, cancellation: AbortSignal, progress: (phase: SshNodeInstallPhase) => void,
): Promise<TargetProbe> {
  progress('connecting')
  // 只有已通过连接或测试验证的主机才会提供安装入口；指纹变化时回到正常连接流程确认。
  const { client, stopVerifying } = await dialTarget(context, cancellation, false)
  try {
    const probe = await probeRemote(client, cancellation)
    if (probe.nodePath) return { os: probe.os, nodeVersion: probe.nodeVersion }
    const platform = downloadPlatform(probe)
    if (!platform || !probe.home) throw new Error('此主机不支持通过 SSH 安装 Node.js，请手动安装')

    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(transferTimeoutMs)])
    const directory = await mkdtemp(join(tmpdir(), 'qn-ssh-node-'))
    try {
      progress('downloading')
      const manifest = await request(`${releaseUrl}/latest-v${ltsMajor}.x/SHASUMS256.txt`, signal)
      const { version, file, sha256 } = selectNodeRelease(await manifest.text(), platform)
      const download = join(directory, 'node-download')
      await downloadFile(`${releaseUrl}/${version}/${file}`, download, sha256, signal)

      const remote = remoteInstall(probe, platform, version)
      signal.throwIfAborted()
      await execChecked(client, remote.prepare)
      try {
        progress('uploading')
        await uploadSshNodeFile(client, download, remote.upload, signal)
        progress('verifying')
        signal.throwIfAborted()
        const hash = parseRemoteSha((await execChecked(client, remote.checksum)).stdout)
        if (hash !== sha256) throw new Error('远端 Node.js 文件校验失败')
        signal.throwIfAborted()
        const tested = await execChecked(client, remote.verify)
        if (!tested.stdout.split(/\r?\n/).includes(version)) throw new Error('无法验证远端 Node.js 版本')
        signal.throwIfAborted()

        // 最后一步只做同目录原子移动，进入这一步后不再接受取消。
        progress('finishing')
        await execChecked(client, remote.commit)
        return { os: probe.os, nodeVersion: version }
      } finally {
        await execChecked(client, remote.cleanup, 5000).catch(() => undefined)
      }
    } catch (err) {
      if (signal.aborted && !cancellation.aborted) throw new Error('Node.js 下载或上传超时，请重试')
      throw err
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  } finally {
    stopVerifying()
    client.end()
  }
}
