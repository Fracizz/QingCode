import { compareUpdateVersions, githubReleaseRepository } from '../packages/protocol/src/appUpdates.ts'
import { listGiteeReleaseItems } from './gitee-release-client.mjs'

// Gitee 将仓库和发行版附件合并计费，给发行版以外的附件及统计延迟留出余量。
const releaseBudgetBytes = 900_000_000
const versionFromTag = (tag) => typeof tag === 'string'
  ? /^next-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(?:0|[1-9]\d*))?)$/.exec(tag)?.[1]
  : undefined

function nextAssets(version, attachments) {
  const installer = `QingCode-Next-${version}-x64.exe`
  const android = `QingCode-Next-${version}-android.apk`
  const checksum = `SHA256SUMS-${version}.txt`
  const files = attachments.filter(({ size }) => size > 0)
  const full = files.find(({ name }) => name === installer)
  const apk = files.find(({ name }) => name === android)
  const manifest = files.find(({ name }) => name === checksum)
  const parts = files.filter(({ name }) => name.startsWith(installer) && /^\.part0[1-6]$/.test(name.slice(installer.length)))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { installer, full, apk, manifest, parts }
}

async function githubBackup(tag) {
  const token = process.env.GH_TOKEN
  const response = await fetch(`https://api.github.com/repos/${githubReleaseRepository}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 404) return []
  if (!response.ok) throw new Error(`GitHub backup lookup for ${tag} failed (HTTP ${response.status})`)
  const release = await response.json()
  if (release.tag_name !== tag || release.draft !== false || !Array.isArray(release.assets)) return []
  return release.assets.filter(({ name, size, state, digest, browser_download_url: url }) =>
    Number.isSafeInteger(size) && size > 0 && state === 'uploaded' && /^sha256:[a-f0-9]{64}$/i.test(digest) &&
    url === `https://github.com/${githubReleaseRepository}/releases/download/${tag}/${name}`)
}

function backedUpAttachments(attachments, { installer, full, apk, manifest, parts }, backup) {
  const windows = backup.find(({ name }) => name === installer)
  const exact = (file) => file && backup.some(({ name, size }) => name === file.name && size === file.size)
  const removable = []
  if (exact(full)) removable.push(full)
  // GitHub 留存的是整包。允许清掉上次中断后剩下的分片，或从未传齐的分片。
  if (parts.length && windows?.size >= parts.reduce((total, { size }) => total + size, 0)) removable.push(...parts)
  if (exact(apk)) removable.push(apk)
  // 若该发行版还有其他附件，保留它们可能使用的校验清单。
  if (removable.length && removable.length + 1 === attachments.length && exact(manifest)) removable.unshift(manifest)
  return removable
}

export async function ensureGiteeReleaseCapacity(request, {
  tag, additionalBytes, replacedReleaseId, budgetBytes = releaseBudgetBytes, readBackup = githubBackup,
}) {
  if (additionalBytes === 0) return
  const releases = await listGiteeReleaseItems(request, '/releases')
  const inventory = []
  let projected = additionalBytes
  // 限制并发，旧发行版的列表响应也可能只有源码链接，需要读取附件接口。
  for (let index = 0; index < releases.length; index += 4) {
    const batch = await Promise.all(releases.slice(index, index + 4).map(async (release) => {
      const endpoint = `/releases/${release.id}/attach_files`
      const attachments = await listGiteeReleaseItems(request, endpoint)
      if (attachments.some(({ size, name }) => !Number.isSafeInteger(size) || size < 0 || typeof name !== 'string')) {
        throw new Error(`Invalid Gitee attachment metadata at ${endpoint}`)
      }
      const version = versionFromTag(release.tag_name)
      const assets = version ? nextAssets(version, attachments) : undefined
      return { release, endpoint, attachments, version, assets }
    }))
    for (const item of batch) {
      if (item.release.id === replacedReleaseId) continue
      projected += item.attachments.reduce((total, { size }) => total + size, 0)
      if (item.version && !item.release.draft && item.attachments.length) inventory.push(item)
    }
  }
  if (projected <= budgetBytes) return

  const newestFirst = inventory.sort((a, b) => compareUpdateVersions(b.version, a.version))
  const complete = ({ assets }) => assets.apk && assets.manifest && (assets.full ||
    (assets.parts.length >= 2 && assets.parts.every(({ name }, index) => name.endsWith(`.part0${index + 1}`))))
  const latestStable = newestFirst.find((item) => !item.version.includes('-beta.') && complete(item))
  const latestBeta = newestFirst.find((item) => item.version.includes('-beta.') && complete(item))
  const incoming = versionFromTag(tag)
  const plan = []
  // 先规划到足够空间，再动附件。补发旧版也不能挤掉任何更新版本。
  for (const item of [...newestFirst].reverse()) {
    if (item === latestStable || item === latestBeta || item.release.tag_name === tag ||
        (incoming && compareUpdateVersions(item.version, incoming) >= 0)) continue
    const backup = await readBackup(item.release.tag_name)
    const removable = backedUpAttachments(item.attachments, item.assets, backup)
    if (removable.length) {
      plan.push({ endpoint: item.endpoint, tag: item.release.tag_name, files: removable })
      projected -= removable.reduce((total, file) => total + file.size, 0)
    }
    if (projected <= budgetBytes) break
  }
  if (projected > budgetBytes) {
    throw new Error(`Gitee release attachments need ${projected - budgetBytes} more bytes after eligible cleanup. Check repository-wide attachment usage.`)
  }
  for (const { endpoint, tag: oldTag, files } of plan) {
    for (const file of files) await request(`${endpoint}/${file.id}`, { method: 'DELETE', allowMissing: true })
    const remaining = new Set((await listGiteeReleaseItems(request, endpoint)).map(({ id }) => id))
    if (files.some(({ id }) => remaining.has(id))) throw new Error(`Gitee still lists attachments scheduled for cleanup on ${oldTag}`)
    for (const file of files) console.log(`Removed old Gitee mirror attachment ${oldTag}/${file.name} (${file.size} bytes)`)
  }
}
