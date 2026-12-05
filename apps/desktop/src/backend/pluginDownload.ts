import { createHash } from 'node:crypto'
import {
  autoInstallPlugin, isUpdateDownloadHost, MAX_PLUGIN_ARCHIVE_BYTES, pluginDownloads,
  type AutoInstallPluginTool, type RgPluginPlatform, type UpdateSource,
} from '@qn/protocol'
import { unpackToolPlugin } from './pluginPackages'
import { RouterError } from './router'

type Fetch = (url: string, init: { redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>

// 校验文件很小，压缩包较大；两个来源最坏合计约 5 分钟，用户可随时取消。
const CHECKSUM_TIMEOUT_MS = 30_000
const ARCHIVE_TIMEOUT_MS = 120_000
const MAX_REDIRECTS = 5

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** 只允许 HTTPS 与对应来源的下载域名，重定向逐跳核对，响应体限长读取。 */
async function fetchLimited(url: string, source: UpdateSource, limit: number, fetchImpl: Fetch, cancel?: AbortSignal): Promise<Buffer> {
  const signal = AbortSignal.any([AbortSignal.timeout(limit <= 256 ? CHECKSUM_TIMEOUT_MS : ARCHIVE_TIMEOUT_MS), ...(cancel ? [cancel] : [])])
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const endpoint = new URL(current)
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
        !isUpdateDownloadHost(endpoint.hostname, source)) throw new Error('下载地址不受信任')
    const response = await fetchImpl(current, { redirect: 'manual', signal, headers: { 'Accept-Encoding': 'identity' } })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error('重定向缺少目标')
      current = new URL(location, current).toString()
      continue
    }
    const { status } = response
    if (status !== 200 || !response.body) throw new Error(`下载失败（HTTP ${status}）`)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength
      if (total > limit) throw new Error('下载内容超出大小上限')
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }
  throw new Error('重定向次数过多')
}

/**
 * 按 Gitee 优先、GitHub 回退下载并校验目标平台的 .qnplugin。
 * 信任来自随应用发布的清单：包内可执行文件的 SHA-256 必须与清单一致，下载源只负责传输。
 */
export async function downloadPluginPackage(
  tool: AutoInstallPluginTool, platform: RgPluginPlatform | null, fetchImpl: Fetch = fetch as Fetch, cancel?: AbortSignal,
): Promise<Buffer> {
  const wanted = autoInstallPlugin(tool, platform)
  if (!wanted || !platform) throw new RouterError('not_found', '此平台暂无可自动安装的版本，请手动导入离线包')
  const failures: string[] = []
  for (const download of pluginDownloads(tool, wanted.version, wanted.name)) {
    try {
      const archive = await fetchLimited(download.archive, download.source, MAX_PLUGIN_ARCHIVE_BYTES, fetchImpl, cancel)
      const checksum = (await fetchLimited(download.checksum, download.source, 256, fetchImpl, cancel)).toString('utf8').trim()
      if (checksum !== `${sha256(archive)}  ${wanted.name}`) throw new Error('压缩包 SHA-256 校验失败')
      const { info } = await unpackToolPlugin(archive, tool)
      if (info.platform !== platform || info.version !== wanted.version || info.sha256 !== wanted.binarySha256) {
        throw new Error('插件内容与应用内置清单不符')
      }
      return archive
    } catch (error) {
      // 取消后不再回退到下一个来源。
      if (cancel?.aborted) throw new RouterError('cancelled', '已取消安装')
      failures.push(`${download.source}：${error instanceof Error ? error.message : '下载失败'}`)
    }
  }
  const detail = failures.join('；')
  throw new RouterError('unavailable', `自动下载失败，可手动导入离线包。${detail}`)
}
