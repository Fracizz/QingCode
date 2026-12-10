import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isOfflinePluginTool, isRgPluginPlatform, isRgPluginVersion, MAX_RG_BINARY_BYTES } from '../packages/protocol/src/plugins.ts'
import { root, writePluginPackage } from './plugin-release-lib.mjs'

// 手工制作单个插件包。批量制作与发布见 scripts/release-plugins.mjs。
async function main() {
  const { values } = parseArgs({ options: {
    tool: { type: 'string', default: 'rg' },
    version: { type: 'string' },
    platform: { type: 'string' },
    binary: { type: 'string' },
    license: { type: 'string', multiple: true },
    release: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node --experimental-strip-types scripts/package-rg-plugin.mjs [--tool rg|ccusage] --version X.Y.Z --platform linux-x64 --binary /path/to/binary --license /path/to/LICENSE [--out /path/to/output]')
    return
  }
  const { tool, version, platform, binary, license, release, out } = values
  if (!isOfflinePluginTool(tool) || !isRgPluginVersion(version) || !isRgPluginPlatform(platform) || !binary || !license?.length ||
      (release !== undefined && !/^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-beta\.\d{1,16})?$/.test(release))) {
    throw new Error('参数无效，请用 --help 查看用法')
  }
  const source = await stat(binary)
  if (!source.isFile() || source.size === 0 || source.size > MAX_RG_BINARY_BYTES) throw new Error('插件二进制大小无效')
  const licenses = (await Promise.all(license.map(async (path) =>
    new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))))).join('\n\n')
  // 包内容与 QingCode 版本无关；--release 仅为兼容旧用法，默认目录与批量脚本一致。
  const directory = out ? resolve(out) : join(root, 'release', 'plugins', `${tool}-${version}`)
  const { archivePath, checksumPath } = await writePluginPackage({
    tool, version, platform, binary: await readFile(binary), licenses, directory,
  })
  console.log(archivePath)
  console.log(checksumPath)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
