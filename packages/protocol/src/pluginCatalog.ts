import { giteeReleaseRepository, githubReleaseRepository, type UpdateSource } from './appUpdates'
import { offlinePluginAssetName, type OfflinePluginTool, type RgPluginPlatform } from './plugins'

/**
 * 可由客户端自动下载并安装的离线工具清单，随应用一起发布，是自动安装的信任锚点。
 * `binarySha256` 只收录已在对应平台验收的平台，值为包内可执行文件的 SHA-256，
 * 与 `scripts/plugin-sources.json` 的 `verified` 同步维护。没有登记的平台只能手动导入。
 */
export const AUTO_INSTALL_PLUGINS = {
  ccusage: {
    version: '20.1.2',
    binarySha256: {
      'win32-x64': 'b7e9f8deb48bc5a42b1f50dbec1ae48ca58cba02cde719dd32e6996dbcb1f7af',
      'linux-x64': 'dc7107c5063350aafbaca10bc67679d3226cc9052b9efd79199e63e8dcfa80dd',
    } as Partial<Record<RgPluginPlatform, string>>,
  },
} as const satisfies Partial<Record<OfflinePluginTool, { version: string; binarySha256: Partial<Record<RgPluginPlatform, string>> }>>

export type AutoInstallPluginTool = keyof typeof AUTO_INSTALL_PLUGINS

export function isAutoInstallPluginTool(value: unknown): value is AutoInstallPluginTool {
  return typeof value === 'string' && Object.hasOwn(AUTO_INSTALL_PLUGINS, value)
}

/** 与 `scripts/release-plugins.mjs` 的发布 tag 约定一致。 */
export const pluginReleaseTag = (tool: OfflinePluginTool, version: string): string => `plugin-${tool}-${version}`

export type PluginDownload = { source: UpdateSource; archive: string; checksum: string }

/** 目标平台没有已登记的哈希时返回 null，表示无法自动安装。 */
export function autoInstallPlugin(tool: AutoInstallPluginTool, platform: RgPluginPlatform | null): {
  version: string; binarySha256: string; name: string
} | null {
  const entry = AUTO_INSTALL_PLUGINS[tool]
  const binarySha256 = platform ? (entry.binarySha256 as Partial<Record<RgPluginPlatform, string>>)[platform] : undefined
  if (!platform || !binarySha256) return null
  return { version: entry.version, binarySha256, name: offlinePluginAssetName(tool, { version: entry.version, platform, sha256: binarySha256 }) }
}

/** 按顺序列出下载来源：Gitee 镜像优先，GitHub 回退。 */
export function pluginDownloads(tool: OfflinePluginTool, version: string, name: string): PluginDownload[] {
  const tag = pluginReleaseTag(tool, version)
  const at = (base: string) => ({ archive: `${base}/releases/download/${tag}/${name}`, checksum: `${base}/releases/download/${tag}/${name}.sha256` })
  return [
    ...(giteeReleaseRepository ? [{ source: 'Gitee' as const, ...at(`https://gitee.com/${giteeReleaseRepository}`) }] : []),
    { source: 'GitHub' as const, ...at(`https://github.com/${githubReleaseRepository}`) },
  ]
}
