import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'
import {
  MAX_PLUGIN_ARCHIVE_BYTES, MAX_PLUGIN_JSON_BYTES, MAX_PLUGIN_LICENSE_BYTES, MAX_RG_BINARY_BYTES,
  offlinePluginAssetName, parseOfflinePluginArchive,
} from '../packages/protocol/src/plugins.ts'

export const repository = 'Fracizz/QingCode'
export const root = fileURLToPath(new URL('..', import.meta.url))
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// 上游归档解压后的总量上限，防止异常压缩包耗尽内存。
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024

export async function readLimitedFile(path, limit) {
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

/** 生成 v1 插件包；同名文件已存在时内容必须一致，保证发布附件不可变。 */
export async function writePluginPackage({ tool, version, platform, binary, licenses, directory }) {
  if (!binary.length || binary.length > MAX_RG_BINARY_BYTES) throw new Error(`插件二进制大小无效：${tool} ${platform}`)
  if (!licenses.trim() || Buffer.byteLength(licenses) > MAX_PLUGIN_LICENSE_BYTES) throw new Error(`许可证内容无效：${tool} ${platform}`)
  const info = { platform, version, sha256: sha256(binary) }
  const json = JSON.stringify({ format: 1, tool, info, binary: binary.toString('base64'), license: licenses })
  if (Buffer.byteLength(json) > MAX_PLUGIN_JSON_BYTES) throw new Error('插件 JSON 超出解压大小上限')
  const archive = gzipSync(json, { level: 9 })
  if (archive.length > MAX_PLUGIN_ARCHIVE_BYTES) throw new Error('插件包超出大小上限')
  const name = offlinePluginAssetName(tool, info)
  await mkdir(directory, { recursive: true })
  const archivePath = join(directory, name)
  const checksumPath = `${archivePath}.sha256`
  // 先写临时文件再硬链接，重复执行可补齐尚未写出的校验文件。
  const stage = await mkdtemp(join(directory, `.${tool}-package-`))
  try {
    await writeArtifact(join(stage, name), archivePath, archive)
    await writeArtifact(join(stage, `${name}.sha256`), checksumPath, Buffer.from(`${sha256(archive)}  ${name}\n`, 'utf8'))
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  return { name, archivePath, checksumPath, binarySha256: info.sha256 }
}

async function writeArtifact(staged, path, bytes) {
  await writeFile(staged, bytes, { flag: 'wx' })
  try {
    await link(staged, path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (!(await readFile(path)).equals(bytes)) throw new Error(`同名发布文件已存在且内容不同：${path}`)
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

/** 校验目录中的一对附件，返回校验所读的字节，上传时使用同一份副本。 */
export async function checkPluginPair(directory, name) {
  const checksumName = `${name}.sha256`
  const archive = await readLimitedFile(join(directory, name), MAX_PLUGIN_ARCHIVE_BYTES)
  const checksum = await readLimitedFile(join(directory, checksumName), 256)
  if (checksum.toString('utf8').replace(/\r?\n$/, '') !== `${sha256(archive)}  ${name}`) {
    throw new Error(`插件附件 SHA-256 校验失败：${name}`)
  }
  verifyArchive(name, archive)
  return [
    { name, bytes: archive, hash: sha256(archive) },
    { name: checksumName, bytes: checksum, hash: sha256(checksum) },
  ]
}

/** 校验目录内全部 .qnplugin 及其校验文件，可选择只校验指定附件。 */
export async function checkPluginDirectory(directory, only) {
  const names = new Set(await readdir(directory))
  const packages = [...names].filter((name) => name.endsWith('.qnplugin') && (!only || only.includes(name))).sort()
  if (packages.length === 0) throw new Error(`目录中没有 .qnplugin：${directory}`)
  for (const name of names) {
    if (name.endsWith('.qnplugin.sha256') && !names.has(name.slice(0, -'.sha256'.length))) {
      throw new Error(`找不到校验文件对应的插件包：${name}`)
    }
  }
  const assets = []
  for (const name of packages) {
    if (!names.has(`${name}.sha256`)) throw new Error(`缺少 ${name}.sha256`)
    assets.push(...await checkPluginPair(directory, name))
    console.log(`本地校验通过 ${name}`)
  }
  return assets
}

export function gh(args, cwd = root) {
  return execFileSync('gh', [...args, '--repo', repository], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }).trim()
}

/** 读取 GitHub Release；不存在时返回 null。 */
export function viewRelease(tag) {
  try {
    return JSON.parse(execFileSync('gh', ['release', 'view', tag, '--repo', repository, '--json', 'assets,isDraft,tagName,url'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('缺少 GitHub CLI（gh），只用本地产物时可加 --offline')
    if (/release not found/i.test(String(error.stderr))) return null
    throw new Error(`读取 Release ${tag} 失败：${String(error.stderr).trim()}`)
  }
}

// ---- 上游归档解压，纯 Node 实现，避免新增依赖 ----

function tarString(block, offset, length) {
  const end = block.indexOf(0, offset)
  return block.toString('utf8', offset, end < 0 || end > offset + length ? offset + length : end)
}

/** 读取 tar 或 tar.gz，返回普通文件条目。支持 ustar 前缀、pax 路径与 GNU 长文件名。 */
export function readTar(input) {
  const bytes = input[0] === 0x1f && input[1] === 0x8b ? gunzipSync(input, { maxOutputLength: MAX_EXTRACTED_BYTES }) : input
  const entries = new Map()
  let offset = 0
  let longName
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const size = Number.parseInt(tarString(header, 124, 12).trim() || '0', 8)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('tar 条目大小无效')
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    const data = bytes.subarray(dataStart, dataStart + size)
    if (data.length !== size) throw new Error('tar 归档不完整')
    let name = tarString(header, 0, 100)
    if (tarString(header, 257, 6) === 'ustar') {
      const prefix = tarString(header, 345, 155)
      if (prefix) name = `${prefix}/${name}`
    }
    if (type === 'x') {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1]
      if (path) longName = path
    } else if (type === 'L') {
      longName = tarString(data, 0, data.length)
    } else {
      if (type === '0' || type === '7') entries.set(normalizeEntry(longName ?? name), Buffer.from(data))
      longName = undefined
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

/** 读取 zip，支持存储与 deflate，返回普通文件条目。 */
export function readZip(bytes) {
  let end = -1
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index--) {
    if (bytes.readUInt32LE(index) === 0x06054b50) { end = index; break }
  }
  if (end < 0) throw new Error('zip 归档无效')
  const count = bytes.readUInt16LE(end + 10)
  let pointer = bytes.readUInt32LE(end + 16)
  const entries = new Map()
  let total = 0
  for (let index = 0; index < count; index++) {
    if (bytes.readUInt32LE(pointer) !== 0x02014b50) throw new Error('zip 中央目录无效')
    const flags = bytes.readUInt16LE(pointer + 8)
    const method = bytes.readUInt16LE(pointer + 10)
    const compressed = bytes.readUInt32LE(pointer + 20)
    const size = bytes.readUInt32LE(pointer + 24)
    const nameLength = bytes.readUInt16LE(pointer + 28)
    const local = bytes.readUInt32LE(pointer + 42)
    const name = bytes.toString('utf8', pointer + 46, pointer + 46 + nameLength)
    pointer += 46 + nameLength + bytes.readUInt16LE(pointer + 30) + bytes.readUInt16LE(pointer + 32)
    if (name.endsWith('/')) continue
    if (flags & 1) throw new Error(`zip 条目已加密：${name}`)
    if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('zip 本地文件头无效')
    total += size
    if (total > MAX_EXTRACTED_BYTES) throw new Error('zip 解压内容过大')
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    const raw = bytes.subarray(start, start + compressed)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) })
    else throw new Error(`zip 压缩方式不受支持：${method}`)
    if (data.length !== size) throw new Error(`zip 条目大小不符：${name}`)
    entries.set(normalizeEntry(name), data)
  }
  return entries
}

function normalizeEntry(name) {
  return name.replaceAll('\\', '/').replace(/^\.\//, '')
}

export function readArchive(bytes, format) {
  return format === 'zip' ? readZip(bytes) : readTar(bytes)
}

/** 按文件名选取条目，多个同名时取层级最浅的。 */
export function pickEntry(entries, test) {
  const matches = [...entries.keys()].filter((path) => test(path.split('/').at(-1) ?? '', path))
    .sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right))
  return matches[0]
}

/** 校验 npm 的 SRI 摘要（sha512-…）。 */
export function matchesIntegrity(bytes, integrity) {
  return String(integrity).split(/\s+/).some((item) => {
    const match = /^(sha512|sha384|sha256)-(.+)$/.exec(item)
    return !!match && createHash(match[1]).update(bytes).digest('base64') === match[2]
  })
}
