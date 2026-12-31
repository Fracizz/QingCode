import { spawn } from 'node:child_process'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliDecompress } from 'node:zlib'
import type { ServerResult } from '@qn/protocol'
import { githubRepositoryUrl, isUpdateDownloadHost } from '../../protocol/src/appUpdates'
import type { ServerPaths } from './paths'
import { copyConPty, readGoodServer, recentUpgradeFailure, saveGoodServer } from './serverFallback'
import { UpdateRuntime } from './updateRuntime'
import { replaceDecision, type BuildInfo } from './versionOrder'

declare const __QN_UPDATE_PUBLIC_KEY__: string | undefined
export const updatePublicKey = typeof __QN_UPDATE_PUBLIC_KEY__ === 'string' ? __QN_UPDATE_PUBLIC_KEY__ : ''

const MAX_ARCHIVE = 6 * 1024 * 1024
const MAX_MANIFEST = 4096
const unpack = promisify(brotliDecompress)
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type Result = ServerResult<'server.update'>
interface Release {
  version: string
  runtimeVersion: string
  builtAt: number
  minNode: number
  sha256: string
  size: number
}

export function verifyServerRelease(text: string, trusted: string): Release {
  if (!trusted || text.length > MAX_MANIFEST) throw new Error('invalid manifest')
  const { payload, signature } = JSON.parse(text)
  const key = createPublicKey({ key: Buffer.from(trusted, 'base64'), type: 'spki', format: 'der' })
  if (typeof payload !== 'string' || typeof signature !== 'string' || key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) throw new Error('invalid signature')
  const info = JSON.parse(payload)
  if (info.format !== 'qn-server-v1' || info.updateKey !== trusted ||
      typeof info.version !== 'string' || !/^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(info.version) ||
      typeof info.runtimeVersion !== 'string' || !info.runtimeVersion.startsWith(info.version + '+') ||
      !/^[a-f0-9]{12}$/.test(info.runtimeVersion.slice(info.version.length + 1)) ||
      !Number.isSafeInteger(info.builtAt) || info.builtAt <= 0 || !Number.isSafeInteger(info.minNode) || info.minNode < 18 ||
      !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > 16 * 1024 * 1024 ||
      typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(info.sha256)) throw new Error('invalid release')
  return info
}

// 下载地址只能由程序和已验签版本生成。Hub、直连端均不能传入 URL、文件路径或启动参数。
async function download(url: string, limit: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(15_000)
  for (let hop = 0; hop <= 5; hop++) {
    const endpoint = new URL(url)
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
        !isUpdateDownloadHost(endpoint.hostname, 'GitHub')) break
    const response = await fetch(url, { redirect: 'manual', signal })
    if (response.status === 200 && response.body) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if ((total += chunk.length) > limit) throw new Error('oversize')
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    }
    await response.body?.cancel()
    const next = response.headers.get('location')
    if (!next || response.status < 300 || response.status >= 400) break
    url = new URL(next, url).href
  }
  throw new Error('download failed')
}

interface UpdateOptions {
  paths: ServerPaths
  current: BuildInfo
  script: string
  trusted: string
  stage?(build: BuildInfo, sha256: string): void
  busy(): boolean
  enabled(): boolean
  warn(message: string): void
}

interface Pending {
  info: Release
  script: string
  program: string
}

// 一个 daemon 只维护一个候选版本。只由新包自己的 ensure --replace 经主令牌 IPC 请求空闲替换。
export class ServerUpdater {
  private pending?: Pending
  private preparing = false
  private launching = false
  private stopped = false
  private nextAttempt = 0
  private nextCheck = Date.now() + 60_000

  private readonly runtime: UpdateRuntime

  constructor(private readonly options: UpdateOptions) {
    this.runtime = new UpdateRuntime(options.paths)
  }

  stop(): void {
    this.stopped = true
  }

  async offer(manifest: unknown, archive?: unknown, runtime?: unknown, periodic = false): Promise<Result> {
    const { current, paths, trusted } = this.options
    if (this.stopped || !trusted || !this.options.enabled()) return { status: 'disabled' }
    if (typeof manifest !== 'string') throw new Error('invalid manifest')
    const info = verifyServerRelease(manifest, trusted)
    const candidate = { version: info.runtimeVersion, builtAt: info.builtAt }
    if (info.version.includes('-beta.') && (periodic || !current.version.includes('-beta.'))) return { status: 'incompatible' }
    if (replaceDecision(current, candidate) !== 'upgrade') return { status: 'current' }
    if (recentUpgradeFailure(paths.runDir, info.runtimeVersion)) return { status: 'cooldown' }
    if (this.preparing || this.launching) return { status: 'busy' }
    if (this.pending && replaceDecision({
      version: this.pending.info.runtimeVersion, builtAt: this.pending.info.builtAt,
    }, candidate) !== 'upgrade') return { status: 'queued' }
    this.preparing = true
    try {
      const program = await this.runtime.resolve(info.minNode, runtime)
      if (typeof program !== 'string') return program
      const dir = join(paths.stateDir, 'bin', info.version + '-' + info.sha256.slice(0, 12))
      const script = join(dir, 'qn-server.cjs')
      if (await fileHash(script) !== info.sha256) {
        let bytes: Buffer
        if (archive !== undefined) {
          if (typeof archive !== 'string' || archive.length > MAX_ARCHIVE * 4 / 3) throw new Error('invalid archive')
          bytes = await decode(Buffer.from(archive, 'base64'), info)
        } else {
          try {
            const url = `${githubRepositoryUrl}/releases/download/next-v${info.version}/qn-server.cjs.br`
            bytes = await decode(await download(url, MAX_ARCHIVE), info)
          } catch {
            return { status: 'relay' }
          }
        }
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const tmp = join(dir, randomUUID() + '.tmp')
        try {
          await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 })
          await rename(tmp, script)
        } finally {
          await rm(tmp, { force: true })
        }
      }
      if (!copyConPty(this.options.script, dir)) this.options.warn('复制 ConPTY 失败，更新后终端启动会变慢') // i18n-ignore: 仅进日志
      this.pending = { info, program, script }
      if (program === process.execPath) this.options.stage?.(candidate, info.sha256)
      this.nextAttempt = 0
      return { status: 'queued' }
    } finally {
      this.preparing = false
    }
  }

  /** 复用 daemon 的空闲轮询。任务刚完成时不立即退出，留时间让响应送达。 */
  tick(now = Date.now()): void {
    if (this.stopped || this.preparing || this.launching || !this.options.trusted) return
    if (!this.options.enabled()) {
      this.pending = undefined
      return
    }
    if (this.pending) {
      if (now < this.nextAttempt || this.options.busy()) return
      this.nextAttempt = now + 60_000
      this.launching = true
      void this.launch(this.pending).catch(() => this.options.warn('Server 更新启动失败，保留当前版本'))
        .finally(() => { this.launching = false })
    } else if (now >= this.nextCheck) {
      this.nextCheck = now + 24 * 60 * 60_000
      void this.checkStable().catch(() => { this.nextCheck = Date.now() + 60 * 60_000 })
    }
  }

  private async checkStable(): Promise<void> {
    const url = `${githubRepositoryUrl}/releases/latest/download/qn-server-update.json`
    const result = await this.offer((await download(url, MAX_MANIFEST)).toString('utf8'), undefined, undefined, true)
    if (result.status === 'relay' || result.status === 'runtime' || result.status === 'busy') throw new Error('retry')
  }

  private async launch(pending: Pending): Promise<void> {
    const { paths, script, current } = this.options
    if (await fileHash(pending.script) !== pending.info.sha256 || !await this.runtime.verifyProgram(pending.program)) {
      this.pending = undefined
      throw new Error('corrupt script')
    }
    if (this.stopped || !this.options.enabled() || this.options.busy()) return
    if (recentUpgradeFailure(paths.runDir, pending.info.runtimeVersion)) {
      this.pending = undefined
      return
    }
    // daemon 也可以脱离 ensure 单独启动，切换前确保有可回滚的副本。
    if (!readGoodServer(paths.runDir)) saveGoodServer(paths.runDir, { version: current.version, script, program: process.execPath })
    if (readGoodServer(paths.runDir)?.version !== current.version) throw new Error('missing fallback')
    await new Promise<void>((resolve, reject) => {
      // ensure 的标准输出含 IPC 凭据，不能经过直连或写入日志。
      const child = spawn(pending.program, [pending.script, 'ensure', '--state-dir', paths.stateDir, '--replace'], {
        detached: true, stdio: 'ignore', windowsHide: true,
      })
      child.once('error', reject)
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('ensure failed')))
      child.unref()
    })
  }
}

async function fileHash(file: string): Promise<string | undefined> {
  try {
    return sha256(await readFile(file))
  } catch {
    return undefined
  }
}

async function decode(data: Buffer, info: Release): Promise<Buffer> {
  if (!data.length || data.length > MAX_ARCHIVE) throw new Error('invalid archive')
  const bytes = await unpack(data, { maxOutputLength: info.size })
  if (bytes.length !== info.size || sha256(bytes) !== info.sha256) throw new Error('invalid digest')
  return bytes
}
