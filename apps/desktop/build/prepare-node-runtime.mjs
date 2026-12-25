import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import runtimes from '../src/shared/nodeRuntimes.json' with { type: 'json' }

async function prepareWindowsNode(destination, tmp) {
  const { version, sha256, archiveSha256 } = runtimes['win-x64']
  const file = `node-${version}-win-x64.zip`
  // 保留官方 ZIP 和其中的许可。与标准版共用远端解包流程，只提取 node.exe。
  const local = process.env.QINGCODE_WINDOWS_NODE_ZIP
  if (local) {
    await copyFile(local, tmp)
  } else {
    const url = `https://nodejs.org/dist/${version}/${file}`
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) })
    if (!response.ok || !response.body) throw new Error(`下载 ${file} 失败 (HTTP ${response.status})`)
    await pipeline(response.body, createWriteStream(tmp))
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(tmp)) hash.update(chunk)
  if (hash.digest('hex') !== archiveSha256) throw new Error('内置 Windows x64 Node ZIP 校验失败')
  await rename(tmp, join(destination, file))
  return { version, file, sha256, archiveSha256 }
}

export async function prepareNodeRuntime(destination) {
  const { version, sha256 } = runtimes['linux-x64']
  const file = `node-${version}-linux-x64`
  const assets = new URL('./node-runtime/', import.meta.url)
  await mkdir(destination, { recursive: true })
  const tmp = join(destination, `.${file}-${randomUUID()}`)
  try {
    const hash = createHash('sha256')
    const archive = createHash('sha256')
    const unzip = createGunzip()
    unzip.on('data', (chunk) => hash.update(chunk))
    // 打包时保留 gzip，远端沿用原有解压后哈希目录，升级无需重新上传。
    await copyFile(new URL(`${file}.gz`, assets), tmp)
    const source = createReadStream(tmp)
    source.on('data', (chunk) => archive.update(chunk))
    await pipeline(source, unzip)
    if (hash.digest('hex') !== sha256 || archive.digest('hex') !== runtimes['linux-x64'].gzipSha256) throw new Error('内置 Linux x64 Node 校验失败')
    await rename(tmp, join(destination, `${file}.gz`))
    await rm(join(destination, file), { force: true })
    await copyFile(new URL('LICENSE', assets), join(destination, 'LICENSE'))
    const targets = {
      'linux-x64': { file: `${file}.gz`, sha256, archiveSha256: runtimes['linux-x64'].gzipSha256 },
      'win-x64': await prepareWindowsNode(destination, tmp),
    }
    const manifest = { version, targets }
    await writeFile(tmp, JSON.stringify(manifest, null, 2))
    await rename(tmp, join(destination, 'manifest.json'))
  } finally {
    await rm(tmp, { force: true })
  }
}
