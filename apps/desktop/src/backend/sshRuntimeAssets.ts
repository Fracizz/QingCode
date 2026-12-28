import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { formatSize, parseRuntimeManifest, runtimeTargetKey, type RemoteProbe } from './remoteCommands'
import { githubRepositoryUrl } from '../../../../packages/protocol/src/appUpdates'
import runtimes from '../shared/nodeRuntimes.json'
import { downloadFile } from './sshNodeDownload'

export interface RuntimeCandidate {
  version: string
  file: string
  sha256: string
  archiveSha256?: string
  url?: string
  mirrorUrl?: string
}

// 打包、GitHub 归档与在线安装共用固定摘要，下载响应不参与决定信任的摘要。
const pins: Record<string, typeof runtimes['win-x64']> = runtimes

export function runtimePlatform({ os, arch, libc }: RemoteProbe): string | null {
  if (os === 'Windows') {
    if (/^(amd64|x64)$/i.test(arch)) return 'win-x64'
    return /^arm64$/i.test(arch) ? 'win-arm64' : null
  }
  const key = runtimeTargetKey(os, arch)
  return key && os === 'Linux' && libc === 'musl' ? `${key}-musl` : key
}

function missing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

export async function findRuntimeCandidate(resources: string, probe: RemoteProbe): Promise<RuntimeCandidate | null> {
  const key = runtimePlatform(probe)
  if (!key || !probe.home) return null
  return runtimeForPlatform(resources, key)
}

export async function runtimeForPlatform(resources: string, key: string): Promise<RuntimeCandidate | null> {
  if (!Object.hasOwn(pins, key)) return null
  // 开发时与安装包内的资源布局不同。旧版未压缩清单继续可用。
  for (const root of [resources, join(resources, 'server')]) {
    const dir = join(root, 'node-runtime')
    const raw = await readFile(join(dir, 'manifest.json'), 'utf8').catch(missing)
    if (raw === undefined) continue
    const manifest = parseRuntimeManifest(JSON.parse(raw))
    const entry = manifest.targets[key]
    if (!entry) continue
    const file = join(dir, entry.file)
    if ((await stat(file).catch(missing))?.isFile()) return { ...entry, version: entry.version ?? manifest.version, file }
  }
  return onlineRuntime(key)
}

export function onlineRuntime(key: string): RuntimeCandidate | null {
  const pin = Object.hasOwn(pins, key) ? pins[key] : undefined
  if (!pin) return null
  const { version } = pin
  const file = `node-${version}-${key}.${key.startsWith('win-') ? 'zip' : 'tar.gz'}`
  return {
    ...pin, file, url: `https://nodejs.org/dist/${version}/${file}`,
    mirrorUrl: `${githubRepositoryUrl}/releases/download/node-runtime-${version}/${file}`,
  }
}

async function fileHash(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** 在用户数据目录保留原始发布包，离线时也可以按同名文件预置。不同连接独立取消。 */
export async function runtimeFile(
  asset: RuntimeCandidate, userData: string, report: (message: string) => void, signal?: AbortSignal,
): Promise<string> {
  const hash = asset.archiveSha256 ?? asset.sha256
  if (!asset.url) {
    if (await fileHash(asset.file) !== hash) throw new Error('内置 Node 校验失败，已取消部署')
    return asset.file
  }
  // 老缓存和用户手工放入的离线包无法区分，继续只读复用。仅自动下载的新包纳入清理。
  const offline = join(userData, 'node-runtime', asset.file)
  if (await fileHash(offline).catch(missing) === hash) return offline
  const dir = join(userData, 'runtime-downloads')
  const file = join(dir, asset.file)
  if (await fileHash(file).catch(missing) === hash) return file
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  const timeout = AbortSignal.timeout(5 * 60_000)
  let last = 0
  report('正在下载 QingCode 专用 Node 运行时')
  try {
    const cancel = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal ?? timeout
    const progress = (bytes: number) => {
      if (Date.now() - last < 1000) return
      last = Date.now()
      report(`正在下载 QingCode 专用 Node 运行时（${formatSize(bytes)}）`)
    }
    if (asset.mirrorUrl && typeof AbortSignal.any === 'function') {
      try {
        // 为官网回退预留时间，取消整个连接时不再尝试其他源。
        const mirrorSignal = AbortSignal.any([cancel, AbortSignal.timeout(60_000)])
        await downloadFile(asset.mirrorUrl, tmp, hash, mirrorSignal, progress)
      } catch {
        cancel.throwIfAborted()
        await downloadFile(asset.url, tmp, hash, cancel, progress)
      }
    } else {
      await downloadFile(asset.url, tmp, hash, cancel, progress)
    }
    cancel.throwIfAborted()
    await rename(tmp, file)
    return file
  } catch (cause) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new Error('Node.js 下载或上传超时，请重试')
    const detail = cause instanceof Error ? cause.message : 'Node.js 下载文件校验失败'
    throw new Error(`${detail}。可将离线包放到电脑的 ${offline}`)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
