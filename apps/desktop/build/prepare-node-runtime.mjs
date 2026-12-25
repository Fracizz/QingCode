import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

export async function prepareNodeRuntime(destination) {
  const { version, sha256 } = JSON.parse(await readFile(new URL('../src/shared/linuxNodeRuntime.json', import.meta.url), 'utf8'))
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
    if (hash.digest('hex') !== sha256) throw new Error('内置 Linux x64 Node 校验失败')
    await rename(tmp, join(destination, `${file}.gz`))
    await rm(join(destination, file), { force: true })
    await copyFile(new URL('LICENSE', assets), join(destination, 'LICENSE'))
    const manifest = { version, targets: { 'linux-x64': { file: `${file}.gz`, sha256, archiveSha256: archive.digest('hex') } } }
    await writeFile(tmp, JSON.stringify(manifest, null, 2))
    await rename(tmp, join(destination, 'manifest.json'))
  } finally {
    await rm(tmp, { force: true })
  }
}
