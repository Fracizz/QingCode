import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { MAX_PLUGIN_ARCHIVE_BYTES, MAX_PLUGIN_JSON_BYTES, MAX_RG_BINARY_BYTES, parseOfflinePluginArchive, RG_PLUGIN_PLATFORMS, type OfflinePluginTool, type RgPluginInfo, type RgPluginPlatform } from '@qn/protocol'
import { RouterError } from './router'

const unzip = promisify(gunzip)

async function readArchive(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PLUGIN_ARCHIVE_BYTES) {
      throw new RouterError('invalid_params', '插件包大小无效')
    }
    const chunks: Buffer[] = []
    for await (const chunk of handle.createReadStream({ end: MAX_PLUGIN_ARCHIVE_BYTES, autoClose: false })) {
      chunks.push(chunk as Buffer)
    }
    const archive = Buffer.concat(chunks)
    if (archive.length > MAX_PLUGIN_ARCHIVE_BYTES) throw new RouterError('invalid_params', '插件包大小无效')
    return archive
  } finally {
    await handle.close()
  }
}

export async function unpackToolPlugin(archive: Buffer, expectedTool?: OfflinePluginTool): Promise<{
  tool: OfflinePluginTool; info: RgPluginInfo; binary: string
}> {
  let raw: unknown
  try {
    const bytes = await unzip(archive, { maxOutputLength: MAX_PLUGIN_JSON_BYTES })
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    throw new RouterError('invalid_params', '插件包格式无效')
  }
  const pack = parseOfflinePluginArchive(raw, expectedTool)
  if (!pack) throw new RouterError('invalid_params', '插件包格式无效')
  const { binary, info } = pack
  const bytes = Buffer.from(binary, 'base64')
  if (!bytes.length || bytes.length > MAX_RG_BINARY_BYTES || bytes.toString('base64') !== binary ||
      createHash('sha256').update(bytes).digest('hex') !== info.sha256) {
    throw new RouterError('invalid_params', '插件 SHA-256 校验失败')
  }
  return pack
}

export class PluginPackages {
  readonly #directory: string

  constructor(userData: string) {
    this.#directory = join(userData, 'plugins')
  }

  #path(tool: OfflinePluginTool, platform: RgPluginPlatform): string {
    return join(this.#directory, tool, `${platform}.qnplugin`)
  }

  async list(tool: OfflinePluginTool): Promise<RgPluginInfo[]> {
    const entries: RgPluginInfo[] = []
    // 逐个校验，避免启动管理页时同时解压多个平台的大包。
    for (const platform of RG_PLUGIN_PLATFORMS) {
      const entry = await this.read(tool, platform).catch(() => null)
      if (entry) entries.push(entry.info)
    }
    return entries
  }

  async read(tool: OfflinePluginTool, platform: RgPluginPlatform): Promise<{ info: RgPluginInfo; binary: string }> {
    try {
      const { info, binary } = await unpackToolPlugin(await readArchive(this.#path(tool, platform)), tool)
      if (info.platform !== platform) throw new RouterError('invalid_params', '插件包格式无效')
      return { info, binary }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RouterError('not_found', '请先导入目标平台的插件包')
      throw error
    }
  }

  async import(path: string): Promise<RgPluginInfo & { tool: OfflinePluginTool }> {
    return this.save(await readArchive(path))
  }

  /** 校验并缓存已读入内存的插件包，手动导入与自动下载共用。 */
  async save(archive: Buffer): Promise<RgPluginInfo & { tool: OfflinePluginTool }> {
    const { tool, info } = await unpackToolPlugin(archive)
    await mkdir(join(this.#directory, tool), { recursive: true, mode: 0o700 })
    const destination = this.#path(tool, info.platform)
    const tmp = `${destination}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, archive, { flag: 'wx', mode: 0o600 })
      await rename(tmp, destination)
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined)
    }
    return { ...info, tool }
  }

  async remove(tool: OfflinePluginTool, platform: RgPluginPlatform): Promise<void> {
    await rm(this.#path(tool, platform), { force: true })
  }
}
