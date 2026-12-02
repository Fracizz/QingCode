import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import {
  MAX_PLUGIN_ARCHIVE_BYTES, MAX_PLUGIN_JSON_BYTES, MAX_RG_BINARY_BYTES, offlinePluginAssetName, parseOfflinePluginArchive,
} from '../packages/protocol/src/plugins.ts'
import { androidVersionCode } from './qn-release-version.mjs'

const repository = 'Fracizz/QingCode'
const root = fileURLToPath(new URL('..', import.meta.url))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function readLimitedFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size === 0 || stat.size > limit) throw new Error(`附件大小无效：${path}`)
    const chunks = []
    for await (const chunk of file.createReadStream({ end: stat.size, autoClose: false })) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    if (bytes.length !== stat.size) throw new Error(`读取期间附件发生变化：${path}`)
    return bytes
  } finally {
    await file.close()
  }
}

function verifyArchive(name, archive) {
  let pack
  try {
    const bytes = gunzipSync(archive, { maxOutputLength: MAX_PLUGIN_JSON_BYTES })
    pack = parseOfflinePluginArchive(JSON.parse(utf8.decode(bytes)))
  } catch {
    throw new Error(`插件包格式无效：${name}`)
  }
  if (!pack || offlinePluginAssetName(pack.tool, pack.info) !== name) {
    throw new Error(`插件包格式或发布文件名无效：${name}`)
  }
  const binary = Buffer.from(pack.binary, 'base64')
  if (binary.length === 0 || binary.length > MAX_RG_BINARY_BYTES || binary.toString('base64') !== pack.binary ||
      sha256(binary) !== pack.info.sha256) throw new Error(`插件包内二进制 SHA-256 校验失败：${name}`)
}

async function prepareAssets(directory, stagingDirectory) {
  const names = new Set(await readdir(directory))
  const packages = [...names].filter((name) => name.endsWith('.qnplugin')).sort()
  if (packages.length === 0) throw new Error(`目录中没有 .qnplugin：${directory}`)
  for (const name of names) {
    if (name.endsWith('.qnplugin.sha256') && !names.has(name.slice(0, -'.sha256'.length))) {
      throw new Error(`找不到校验文件对应的插件包：${name}`)
    }
  }

  const assets = []
  for (const name of packages) {
    const checksumName = `${name}.sha256`
    if (!names.has(checksumName)) throw new Error(`缺少 ${checksumName}`)
    const archive = await readLimitedFile(join(directory, name), MAX_PLUGIN_ARCHIVE_BYTES)
    const checksum = await readLimitedFile(join(directory, checksumName), 256)
    const hash = sha256(archive)
    if (checksum.toString('utf8').replace(/\r?\n$/, '') !== `${hash}  ${name}`) {
      throw new Error(`插件附件 SHA-256 校验失败：${name}`)
    }
    verifyArchive(name, archive)
    if (stagingDirectory) {
      // 上传校验时读取的字节，避免原目录在上传前被重新打包。
      await writeFile(join(stagingDirectory, name), archive)
      await writeFile(join(stagingDirectory, checksumName), checksum)
    }
    assets.push({ name, hash, size: archive.length }, { name: checksumName, hash: sha256(checksum), size: checksum.length })
    console.log(`本地校验通过 ${name}`)
  }
  return assets
}

function gh(args, cwd = root) {
  return execFileSync('gh', [...args, '--repo', repository], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }).trim()
}

async function verifyRemote(tag, assets, directory) {
  if (assets.length === 0) return
  gh(['release', 'download', tag, '--dir', directory, ...assets.flatMap(({ name }) => ['--pattern', name])])
  for (const { name, hash, size } of assets) {
    const bytes = await readLimitedFile(join(directory, name), size)
    if (sha256(bytes) !== hash) throw new Error(`GitHub 附件与本地校验结果不同：${name}`)
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    dir: { type: 'string' }, check: { type: 'boolean' }, verify: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node --experimental-strip-types scripts/upload-release-plugins.mjs next-vX.Y.Z [--dir <插件目录>] [--check | --verify]')
    return
  }
  const [tag] = positionals
  if (positionals.length !== 1 || !/^next-v\d+\.\d+\.\d+$/.test(tag ?? '') || (values.check && values.verify)) {
    throw new Error('请指定正式版标签 next-vX.Y.Z，用 --help 查看用法')
  }
  const version = tag.slice('next-v'.length)
  androidVersionCode(version)
  const directory = values.dir ? resolve(values.dir) : join(root, 'release', 'plugins', version)
  if (values.check) {
    await prepareAssets(directory)
    return
  }

  const temp = await mkdtemp(join(tmpdir(), 'qn-plugin-release-'))
  try {
    const staging = join(temp, 'upload')
    if (!values.verify) await mkdir(staging)
    const assets = await prepareAssets(directory, values.verify ? undefined : staging)
    const release = JSON.parse(gh(['release', 'view', tag, '--json', 'assets,isDraft,isPrerelease,tagName,url']))
    if (release.tagName !== tag || release.isPrerelease) throw new Error(`找不到同标签的正式版 Release：${tag}`)
    if (values.verify && release.isDraft) throw new Error(`Release 尚未公开：${tag}`)
    if (!values.verify && !release.isDraft) {
      throw new Error(`上传需要同标签的正式版 Release 草稿：${tag}`)
    }
    const download = join(temp, 'download')
    if (values.verify) {
      await verifyRemote(tag, assets, download)
    } else {
      const remoteNames = new Set(release.assets.map(({ name }) => name))
      // 中断后可重试，已存在的附件先回读核对，只补传缺少的文件。
      await verifyRemote(tag, assets.filter(({ name }) => remoteNames.has(name)), download)
      const missing = assets.filter(({ name }) => !remoteNames.has(name))
      if (missing.length > 0) {
        gh(['release', 'upload', tag, ...missing.map(({ name }) => name)], staging)
        await verifyRemote(tag, missing, download)
      }
    }
    console.log(`GitHub 附件校验通过 ${release.url}`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error.code === 'ENOENT' && error.path === 'gh' ? '缺少 GitHub CLI（gh）' : error.message)
  process.exitCode = 1
})
