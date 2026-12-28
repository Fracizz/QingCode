import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, chmod, mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'
import type { ServerParams, ServerResult } from '@qn/protocol'
import { onlineRuntime, runtimeFile } from '../../../apps/desktop/src/backend/sshRuntimeAssets'
import pins from '../../../apps/desktop/src/shared/nodeRuntimes.json'
import type { ServerPaths } from './paths'

type Chunk = NonNullable<ServerParams<'server.update'>['runtime']>
const exec = promisify(execFile)
const maxBytes = 128 * 1024 * 1024

function platformKey(): string {
  const os = process.platform === 'win32' ? 'win' : process.platform
  const musl = os === 'linux' && !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime
  return `${os}-${process.arch}${musl ? '-musl' : ''}`
}

async function hash(file: string): Promise<string> {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function extract(archive: string, file: string, output: string, gzip: boolean): Promise<void> {
  const stream = () => createWriteStream(output, { flags: 'wx', mode: 0o600 })
  if (gzip) return pipeline(createReadStream(archive), createGunzip(), stream())
  if (file.endsWith('.zip')) {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$z = [IO.Compression.ZipFile]::OpenRead($env:QN_NODE_ZIP)',
      'try { [IO.Compression.ZipFileExtensions]::ExtractToFile($z.GetEntry($env:QN_NODE_ENTRY), $env:QN_NODE_OUT) } finally { $z.Dispose() }',
    ].join('\n')
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 60_000,
      env: { ...process.env, QN_NODE_ZIP: archive, QN_NODE_ENTRY: file.slice(0, -4) + '/node.exe', QN_NODE_OUT: output },
    })
  } else {
    const child = spawn('tar', ['-xOzf', archive, file.slice(0, -7) + '/bin/node'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000,
    })
    await Promise.all([pipeline(child.stdout, stream()), new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('tar failed')))
    })])
  }
}

// 只有验签后的最低版本高于当前 Node 才会进入这里。路径、版本和两个摘要始终由目标机确定。
export class UpdateRuntime {
  private offset = 0
  private readonly partial: string

  constructor(private readonly paths: ServerPaths, private readonly major = Number(process.versions.node.split('.')[0])) {
    this.partial = join(paths.runDir, 'node-update.part')
  }

  async resolve(minimum: number, chunk?: unknown): Promise<string | ServerResult<'server.update'>> {
    if (this.major >= minimum) return process.execPath
    const platform = platformKey()
    const asset = onlineRuntime(platform)
    if (!asset || Number(asset.version.slice(1).split('.')[0]) < minimum) return { status: 'incompatible' }
    const home = this.paths.customStateDir ? this.paths.stateDir : homedir()
    const dir = join(home, '.qingcode-next', 'runtimes', 'node-' + asset.sha256.slice(0, 16), 'bin')
    const program = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    const relay = () => ({ status: 'runtime' as const, platform, sha256: asset.sha256, offset: this.offset })
    let archive: string
    let gzip = false
    if (chunk === undefined) {
      if (await hash(program).catch(() => '') === asset.sha256) {
        await exec(program, ['-e', '0'], { windowsHide: true, timeout: 10_000 })
        return program
      }
      this.offset = 0
      try {
        archive = await runtimeFile(asset, this.paths.stateDir, () => {}, AbortSignal.timeout(25_000))
      } catch {
        return relay()
      }
    } else {
      const part = chunk as Partial<Chunk> | null
      if (!part || part.offset !== this.offset || typeof part.data !== 'string' || !part.data.length ||
          part.data.length > 1_500_000 || typeof part.last !== 'boolean' || typeof part.gzip !== 'boolean') throw new Error('invalid chunk')
      const data = Buffer.from(part.data, 'base64')
      if (!data.length || this.offset + data.length > maxBytes) throw new Error('oversize')
      if (!this.offset) await rm(this.partial, { force: true })
      await appendFile(this.partial, data, { flag: this.offset ? 'a' : 'wx', mode: 0o600 })
      this.offset += data.length
      if (!part.last) return relay()
      this.offset = 0
      archive = this.partial
      gzip = part.gzip
    }
    const tmp = join(dir, randomUUID() + (process.platform === 'win32' ? '.exe' : '.tmp'))
    try {
      const expected = gzip ? (platform === 'linux-x64' ? pins['linux-x64'].gzipSha256 : null) : asset.archiveSha256
      if (!expected || await hash(archive) !== expected) throw new Error('invalid runtime archive')
      await mkdir(dir, { mode: 0o700, recursive: true })
      await extract(archive, asset.file, tmp, gzip)
      if (await hash(tmp) !== asset.sha256) throw new Error('invalid runtime executable')
      await chmod(tmp, 0o700)
      await exec(tmp, ['-e', '0'], { windowsHide: true, timeout: 10_000 })
      await rename(tmp, program)
      return program
    } finally {
      if (archive === this.partial) await rm(archive, { force: true })
      await rm(tmp, { force: true })
    }
  }

  async verifyProgram(program: string): Promise<boolean> {
    if (program === process.execPath) return true
    const asset = onlineRuntime(platformKey())
    return !!asset && await hash(program).catch(() => '') === asset.sha256
  }
}
