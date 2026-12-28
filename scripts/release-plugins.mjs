import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  isOfflinePluginTool, isRgPluginPlatform, isRgPluginVersion, offlinePluginAssetName, RG_PLUGIN_PLATFORMS,
} from '../packages/protocol/src/plugins.ts'
import { giteeReleaseClient, listGiteeReleaseItems } from './gitee-release-client.mjs'
import { ensureGiteeReleaseCapacity } from './gitee-release-quota.mjs'
import {
  checkPluginDirectory, checkPluginPair, gh, matchesIntegrity, pickEntry, readArchive, readLimitedFile, repository, root,
  sha256, viewRelease, writePluginPackage,
} from './plugin-release-lib.mjs'

// 插件包内容只取决于工具、上游版本与平台，与 QingCode 版本无关。
// 每个「工具 + 上游版本」发布到独立的 Release（plugin-<工具>-<版本>），上游不升级就一直复用。
const usage = `node --experimental-strip-types scripts/release-plugins.mjs [选项]
  --tool rg|ccusage       只处理指定工具，可重复；默认全部
  --platform <平台>        只处理指定平台，可重复；默认全部 6 个平台
  --sources <文件>         来源清单，默认 scripts/plugin-sources.json
  --root <目录>            本地产物根目录，默认 release/plugins（子目录 <工具>-<版本>）
  --offline               不查询 GitHub，只按本地产物复用
  --publish               上传缺少的附件到 GitHub Release 并回读校验后公开
  --gitee                 同步附件到 Gitee 镜像（需 QINGCODE_GITEE_RELEASE_REPOSITORY、GITEE_ACCESS_TOKEN）
  --all-platforms         发布时包含未列入 verified 的平台
  --check [--dir <目录>]   只离线校验本地产物`

const MAX_UPSTREAM_BYTES = 64 * 1024 * 1024
const releaseTag = (tool, version) => `plugin-${tool}-${version}`
const downloadsDoc = `https://github.com/${repository}/blob/next/docs/plugin-downloads.md`

const rgTargets = {
  'win32-x64': ['x86_64-pc-windows-msvc', 'zip'],
  'win32-arm64': ['aarch64-pc-windows-msvc', 'zip'],
  'linux-x64': ['x86_64-unknown-linux-musl', 'tar.gz'],
  'linux-arm64': ['aarch64-unknown-linux-musl', 'tar.gz'],
  'darwin-x64': ['x86_64-apple-darwin', 'tar.gz'],
  'darwin-arm64': ['aarch64-apple-darwin', 'tar.gz'],
}

/** 各工具的上游来源与归档内文件约定。 */
const tools = {
  rg: {
    homepage: (version) => `https://github.com/BurntSushi/ripgrep/releases/tag/${version}`,
    async source(version, platform) {
      const [target, format] = rgTargets[platform]
      const url = `https://github.com/BurntSushi/ripgrep/releases/download/${version}/ripgrep-${version}-${target}.${format}`
      return { url, checksumUrl: `${url}.sha256`, format }
    },
    binary: (platform) => (name) => name === (platform.startsWith('win32') ? 'rg.exe' : 'rg'),
    licenses: ['LICENSE-MIT', 'UNLICENSE'],
  },
  ccusage: {
    homepage: (version) => `https://github.com/ccusage/ccusage/releases/tag/v${version}`,
    async source(version, platform) {
      return npmSource(`@ccusage/ccusage-${platform}`, version)
    },
    binary: (platform) => (name, path) => name === (platform.startsWith('win32') ? 'ccusage.exe' : 'ccusage') &&
      path.split('/').at(-2) === 'bin',
    licenses: [/^LICEN[CS]E(\.\w+)?$/i],
    // 平台包未附许可证时，取同版本主包的许可证。
    licenseFallback: (version) => npmSource('ccusage', version),
  },
}

async function npmSource(name, version) {
  const metadata = JSON.parse((await fetchBytes(`https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`, 4 * 1024 * 1024)).toString('utf8'))
  const { tarball, integrity } = metadata?.dist ?? {}
  if (typeof tarball !== 'string' || typeof integrity !== 'string') throw new Error(`npm 元数据缺少下载地址或摘要：${name}@${version}`)
  return { url: tarball, integrity, format: 'tgz' }
}

async function fetchBytes(url, limit = MAX_UPSTREAM_BYTES) {
  if (url.startsWith('file:')) {
    const path = fileURLToPath(url)
    if ((await stat(path)).size > limit) throw new Error(`文件过大：${url}`)
    return readFile(path)
  }
  // 需要代理时设置 HTTPS_PROXY 并加 NODE_USE_ENV_PROXY=1。
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) })
  if (!response.ok || !response.body) throw new Error(`下载失败 HTTP ${response.status}：${url}`)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error(`下载内容过大：${url}`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** 下载上游归档并按清单固定摘要、上游校验文件或 npm integrity 校验。 */
async function fetchVerified(source) {
  const bytes = await fetchBytes(source.url)
  const hash = sha256(bytes)
  let verified = false
  if (source.sha256) {
    if (hash !== source.sha256.toLowerCase()) throw new Error(`上游归档 SHA-256 与清单固定值不符：${source.url}`)
    verified = true
  }
  if (source.checksumUrl) {
    // Linux/macOS 为 sha256sum 格式，Windows 为 CertUtil 输出（摘要在第二行），取首个 64 位十六进制串。
    const expected = /\b[a-f0-9]{64}\b/i.exec((await fetchBytes(source.checksumUrl, 4096)).toString('utf8'))?.[0]
    if (expected?.toLowerCase() !== hash) throw new Error(`上游归档 SHA-256 校验失败：${source.url}`)
    verified = true
  }
  if (source.integrity) {
    if (!matchesIntegrity(bytes, source.integrity)) throw new Error(`上游归档 integrity 校验失败：${source.url}`)
    verified = true
  }
  if (!verified) throw new Error(`上游来源缺少可校验的摘要：${source.url}`)
  console.log(`  上游 ${source.url}\n  SHA-256 ${hash}`)
  return readArchive(bytes, source.format)
}

function pickLicenses(entries, rules) {
  const texts = []
  for (const rule of rules) {
    const path = pickEntry(entries, (name) => typeof rule === 'string' ? name === rule : rule.test(name))
    if (!path) return undefined
    texts.push(new TextDecoder('utf-8', { fatal: true }).decode(entries.get(path)))
  }
  return texts.join('\n\n')
}

async function buildPlugin(tool, version, platform, override, directory) {
  const spec = tools[tool]
  const source = override ? { format: override.url.endsWith('.zip') ? 'zip' : 'tgz', ...override } : await spec.source(version, platform)
  const entries = await fetchVerified(source)
  const binaryPath = pickEntry(entries, spec.binary(platform))
  if (!binaryPath) throw new Error(`上游归档中找不到 ${tool} 可执行文件：${source.url}`)
  let licenses = pickLicenses(entries, spec.licenses)
  if (licenses === undefined && spec.licenseFallback) {
    licenses = pickLicenses(await fetchVerified(await spec.licenseFallback(version)), spec.licenses)
  }
  if (licenses === undefined) throw new Error(`上游归档中找不到许可证：${source.url}`)
  return writePluginPackage({ tool, version, platform, binary: entries.get(binaryPath), licenses, directory })
}

async function verifyRemote(tag, assets) {
  if (assets.length === 0) return
  const directory = await mkdtemp(join(tmpdir(), 'qn-plugin-verify-'))
  try {
    gh(['release', 'download', tag, '--dir', directory, ...assets.flatMap(({ name }) => ['--pattern', name])])
    for (const { name, hash, bytes } of assets) {
      if (sha256(await readLimitedFile(join(directory, name), bytes.length)) !== hash) {
        throw new Error(`GitHub 附件与本地校验结果不同：${name}`)
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function releaseNotes(tool, version) {
  return [
    `QingCode Next 离线工具插件 ${tool} ${version}，适用于所有支持插件格式 v1 的 QingCode Next 版本。`,
    `Offline tool plugin ${tool} ${version} for every QingCode Next release that supports plugin format v1.`,
    '',
    `- 下载、校验与安装 / Download and install: ${downloadsDoc}`,
    `- 上游来源 / Upstream: ${tools[tool].homepage(version)}`,
  ].join('\n')
}

async function publishGitHub(tool, version, directory, names) {
  const tag = releaseTag(tool, version)
  let release = viewRelease(tag)
  if (release && release.tagName !== tag) throw new Error(`Release 标签不符：${tag}`)
  const remote = new Set(release?.assets.map(({ name }) => name) ?? [])
  const assets = []
  for (const name of names) {
    if (existsSync(join(directory, name))) assets.push(...await checkPluginPair(directory, name))
    else if (!remote.has(name) || !remote.has(`${name}.sha256`)) throw new Error(`缺少本地附件：${name}`)
  }
  if (!release) {
    // 先建草稿，附件全部回读通过后再公开；--latest=false 避免插件页占用「最新版本」。
    gh(['release', 'create', tag, '--draft', '--latest=false', '--title', `QingCode Next 插件 · ${tool} ${version}`,
      '--notes', releaseNotes(tool, version)])
    release = viewRelease(tag)
    if (!release) throw new Error(`创建 Release 失败：${tag}`)
  }
  // 中断后可重试：已存在的附件先回读核对，只补传缺少的文件。
  await verifyRemote(tag, assets.filter(({ name }) => remote.has(name)))
  const missing = assets.filter(({ name }) => !remote.has(name))
  if (missing.length > 0) {
    const staging = await mkdtemp(join(tmpdir(), 'qn-plugin-upload-'))
    try {
      // 上传校验时读取的字节，避免原目录在上传前被改动。
      for (const { name, bytes } of missing) await writeFile(join(staging, name), bytes)
      gh(['release', 'upload', tag, ...missing.map(({ name }) => name)], staging)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    await verifyRemote(tag, missing)
  }
  if (release.isDraft) gh(['release', 'edit', tag, '--draft=false', '--latest=false'])
  console.log(`GitHub 附件校验通过 ${viewRelease(tag)?.url ?? tag}`)
}

async function publishGitee(tool, version, directory, names) {
  const repo = process.env.QINGCODE_GITEE_RELEASE_REPOSITORY?.trim()
  const token = process.env.GITEE_ACCESS_TOKEN
  if (!repo || !/^\w[\w.-]*\/\w[\w.-]*$/.test(repo) || !token?.trim()) {
    throw new Error('同步 Gitee 需设置 QINGCODE_GITEE_RELEASE_REPOSITORY 与 GITEE_ACCESS_TOKEN')
  }
  const tag = releaseTag(tool, version)
  const ref = `refs/tags/${tag}`
  const lsRemote = (url) => execFileSync('git', ['ls-remote', '--refs', url, ref], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
  const expected = lsRemote(`https://github.com/${repository}.git`)
  if (!expected) throw new Error(`GitHub 上还没有标签 ${tag}，请先用 --publish 公开 GitHub Release`)
  if (lsRemote(`https://gitee.com/${repo}.git`) !== expected) throw new Error(`Gitee 镜像尚未同步标签 ${tag}，稍后重试`)
  const { request, upload } = giteeReleaseClient(repo, token)
  let release = await request(`/releases/tags/${encodeURIComponent(tag)}`, { allowMissing: true })
  const validRelease = (value) => value?.tag_name === tag && Number.isSafeInteger(value.id) && value.id > 0
  if (release && !validRelease(release)) throw new Error('Gitee Release 响应无效')
  const existing = release ? await listGiteeReleaseItems(request, `/releases/${release.id}/attach_files`) : []
  const pending = new Map()
  for (const name of names) {
    for (const { name: file, bytes } of await checkPluginPair(directory, name)) {
      const prior = existing.find((item) => item.name === file)
      if (prior && prior.size !== bytes.length) throw new Error(`Gitee 已有同名但大小不同的附件：${file}`)
      if (!prior) pending.set(file, bytes.length)
    }
  }
  await ensureGiteeReleaseCapacity(request, {
    tag, additionalBytes: [...pending.values()].reduce((total, size) => total + size, 0),
  })
  release ??= await request('/releases', { json: {
    tag_name: tag, name: `QingCode Next 插件 · ${tool} ${version}`, body: releaseNotes(tool, version),
    prerelease: false, target_commitish: expected.split('\t')[0],
  } })
  if (!validRelease(release)) throw new Error('Gitee Release 响应无效')
  const endpoint = `/releases/${release.id}/attach_files`
  for (const [file, size] of pending) {
    const uploaded = await upload(endpoint, join(directory, file))
    if (uploaded.name !== file || uploaded.size !== size) throw new Error(`Gitee 未确认上传 ${file}`)
    console.log(`Gitee 已上传 ${file}`)
  }
  console.log(`Gitee 附件同步完成 https://gitee.com/${repo}/releases/tag/${tag}`)
}

async function main() {
  const { values } = parseArgs({ options: {
    tool: { type: 'string', multiple: true }, platform: { type: 'string', multiple: true },
    sources: { type: 'string' }, root: { type: 'string' }, dir: { type: 'string' },
    offline: { type: 'boolean' }, publish: { type: 'boolean' }, gitee: { type: 'boolean' },
    'all-platforms': { type: 'boolean' }, check: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) return console.log(usage)
  if (values.check && values.dir) return void await checkPluginDirectory(resolve(values.dir))
  if (values.offline && (values.publish || values.gitee)) throw new Error('--offline 不能与发布选项同时使用')

  const manifest = JSON.parse(await readFile(values.sources ? resolve(values.sources) : join(root, 'scripts', 'plugin-sources.json'), 'utf8'))
  const selectedTools = values.tool ?? Object.keys(manifest)
  const selectedPlatforms = values.platform ?? [...RG_PLUGIN_PLATFORMS]
  for (const platform of selectedPlatforms) if (!isRgPluginPlatform(platform)) throw new Error(`未知平台：${platform}`)
  const outputRoot = values.root ? resolve(values.root) : join(root, 'release', 'plugins')

  for (const tool of selectedTools) {
    const entry = manifest[tool]
    if (!isOfflinePluginTool(tool) || !entry || !isRgPluginVersion(entry.version)) throw new Error(`来源清单中的工具或版本无效：${tool}`)
    const { version } = entry
    const verified = entry.verified ?? []
    if (!Array.isArray(verified) || !verified.every(isRgPluginPlatform)) throw new Error(`${tool} 的 verified 平台无效`)
    const tag = releaseTag(tool, version)
    const directory = join(outputRoot, `${tool}-${version}`)
    console.log(`== ${tool} ${version}（Release ${tag}）`)
    if (values.check) {
      if (!existsSync(directory)) {
        console.log(`本地没有产物：${directory}`)
        continue
      }
      await checkPluginDirectory(directory)
      continue
    }

    const release = values.offline ? null : viewRelease(tag)
    const remote = new Set(release && !release.isDraft ? release.assets.map(({ name }) => name) : [])
    const names = []
    for (const platform of selectedPlatforms) {
      const name = offlinePluginAssetName(tool, { platform, version, sha256: '' })
      names.push(name)
      const published = remote.has(name) && remote.has(`${name}.sha256`)
      if (existsSync(join(directory, name))) {
        await checkPluginPair(directory, name)
        console.log(`复用本地 ${name}`)
      } else if (published && !values.gitee) {
        console.log(`复用已发布 ${name}`)
      } else if (published) {
        // 同步 Gitee 需要本地副本，从 GitHub 取回后同样校验。
        await mkdir(directory, { recursive: true })
        gh(['release', 'download', tag, '--dir', directory, '--pattern', name, '--pattern', `${name}.sha256`])
        await checkPluginPair(directory, name)
        console.log(`取回已发布 ${name}`)
      } else {
        console.log(`制作 ${name}`)
        const { binarySha256 } = await buildPlugin(tool, version, platform, entry.sources?.[platform], directory)
        // 自动安装清单（packages/protocol/src/pluginCatalog.ts）登记的是包内可执行文件摘要。
        console.log(`  包内可执行文件 SHA-256 ${binarySha256}`)
      }
    }

    if (!values.publish && !values.gitee) continue
    const publishable = names.filter((_, index) => values['all-platforms'] || verified.includes(selectedPlatforms[index]))
    if (publishable.length === 0) {
      console.log(`跳过发布：${tool} 没有已验收平台。验收后把平台写入 plugin-sources.json 的 verified，或加 --all-platforms`)
      continue
    }
    if (values.publish) await publishGitHub(tool, version, directory, publishable)
    if (values.gitee) await publishGitee(tool, version, directory, publishable)
  }
}

main().catch((error) => {
  console.error(error.code === 'ENOENT' && error.path === 'gh' ? '缺少 GitHub CLI（gh）' : error.message)
  process.exitCode = 1
})
