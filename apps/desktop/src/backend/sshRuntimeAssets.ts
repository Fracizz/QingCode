import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { formatSize, parseRuntimeManifest, runtimeTargetKey, type RemoteProbe } from './remoteCommands'
import linuxNode from '../shared/linuxNodeRuntime.json'
import { downloadFile } from './sshNodeDownload'

export interface RuntimeCandidate {
  version: string
  file: string
  sha256: string
  archiveSha256?: string
  url?: string
}

// 固定官方发布包和解包后 node 的摘要。升级时一并更新，不能从下载响应临时决定信任的摘要。
// https://nodejs.org/dist/v24.22.3/SHASUMS256.txt
const ltsVersion = 'v24.22.3'
const pins: Record<string, [archive: string, executable: string]> = {
  // 与离线版共用解压后的哈希。官方下载的是 tar.gz，内置文件只压缩了 node 本身。
  'linux-x64': [linuxNode.tarGzSha256, linuxNode.sha256],
  'linux-x64-musl': [
    '5499b663f62c72093715da98f4aea6f83427ad8bab9cf9c75f0924e0e456ce14',
    '7e027679034844bb06f53bead732673553cf5bb0de424bbbd257b35c989d34b0',
  ],
  'linux-arm64': [
    '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8',
    '8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f',
  ],
  'darwin-x64': [
    '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
    '796184b9a19ed300b1ba7cd0f7e49558fee9fc0f05080bb036025490a5a2edf3',
  ],
  'darwin-arm64': [
    'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
    'ba7073582822078d8c90bca3facacc46690bc5366fab4b815aeef9148cd6e854',
  ],
  'win-x64': [
    'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
    '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6',
  ],
  'win-arm64': [
    'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14',
    '172e320db179ce416fc012b96b9917dacfb442beb081de57c4deaed7b5a24644',
  ],
}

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
  // 开发时与安装包内的资源布局不同。旧版未压缩清单继续可用。
  for (const root of [resources, join(resources, 'server')]) {
    const dir = join(root, 'node-runtime')
    const raw = await readFile(join(dir, 'manifest.json'), 'utf8').catch(missing)
    if (raw === undefined) continue
    const manifest = parseRuntimeManifest(JSON.parse(raw))
    const entry = manifest.targets[key]
    if (!entry) continue
    const file = join(dir, entry.file)
    if ((await stat(file).catch(missing))?.isFile()) return { ...entry, version: manifest.version, file }
  }
  const pin = pins[key]
  if (!pin) return null
  const version = key === 'linux-x64' ? linuxNode.version : ltsVersion
  const file = `node-${version}-${key}.${probe.os === 'Windows' ? 'zip' : 'tar.gz'}`
  return { version, file, url: `https://nodejs.org/dist/${version}/${file}`, archiveSha256: pin[0], sha256: pin[1] }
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
  const dir = join(userData, 'node-runtime')
  const file = join(dir, asset.file)
  if (await fileHash(file).catch(missing) === hash) return file
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  const timeout = AbortSignal.timeout(5 * 60_000)
  let last = 0
  report('正在下载 QingCode 专用 Node 运行时')
  try {
    await downloadFile(asset.url, tmp, hash, signal ? AbortSignal.any([signal, timeout]) : timeout, (bytes) => {
      if (Date.now() - last < 1000) return
      last = Date.now()
      report(`正在下载 QingCode 专用 Node 运行时（${formatSize(bytes)}）`)
    })
    signal?.throwIfAborted()
    await rename(tmp, file)
    return file
  } catch (cause) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new Error('Node.js 下载或上传超时，请重试')
    const detail = cause instanceof Error ? cause.message : 'Node.js 下载文件校验失败'
    throw new Error(`${detail}。可将离线包放到电脑的 ${file}`)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
