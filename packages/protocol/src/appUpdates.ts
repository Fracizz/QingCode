export const githubReleaseRepository = 'Fracizz/QingCode'
export const githubRepositoryUrl = `https://github.com/${githubReleaseRepository}`
declare const __QN_GITEE_RELEASE_REPOSITORY__: string | undefined
const repositoryPattern = /^\w[\w.-]*\/\w[\w.-]*$/
const configuredRepository = typeof __QN_GITEE_RELEASE_REPOSITORY__ === 'string'
  ? __QN_GITEE_RELEASE_REPOSITORY__.trim() : ''
export const giteeReleaseRepository = repositoryPattern.test(configuredRepository)
  ? configuredRepository : 'FrancizTest_admin/qing-code'

export type UpdateSource = 'GitHub' | 'Gitee'
export type UpdatePlatform = 'windows' | 'windows-offline' | 'android'
export type UpdateNotes = { zh?: string; en?: string }
type UpdatePart = { url: string; size?: number }
export type UpdateAsset = {
  source: UpdateSource
  name: string
  url: string
  size?: number
  sha256?: string
  checksumUrl?: string
  parts?: UpdatePart[]
}
export type AppUpdate = { version: string; notes: UpdateNotes; assets: UpdateAsset[] }
export type UpdateProgress = { received: number; total?: number }

export const appReleasePages: ReadonlyArray<{ source: UpdateSource; url: string }> = [
  { source: 'GitHub', url: `${githubRepositoryUrl}/releases` },
  ...(giteeReleaseRepository ? [{ source: 'Gitee' as const, url: `https://gitee.com/${giteeReleaseRepository}/releases` }] : []),
]

export function orderUpdateSources<T extends { source: UpdateSource }>(items: readonly T[], locale: 'zh' | 'en'): T[] {
  const preferred = locale === 'zh' ? 'Gitee' : 'GitHub'
  return [...items].sort((a, b) => Number(b.source === preferred) - Number(a.source === preferred))
}

type Repository = { source: UpdateSource; slug: string }
type ReadMetadata = (url: string) => Promise<unknown>
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/
const sumPattern = /^[a-f0-9]{64}$/i
const maxPackageBytes = 512 * 1024 * 1024
const maxInstallerParts = 6

function versionParts(value: string): number[] | undefined {
  const match = versionPattern.exec(value)
  if (!match) return undefined
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 0)]
  if (!parts.every(Number.isSafeInteger)) return undefined
  parts[3] = match[4] === undefined ? Infinity : parts[3]!
  return parts
}

export function compareUpdateVersions(left: string, right: string): number {
  const a = versionParts(left)
  const b = versionParts(right)
  if (!a || !b) throw new Error('Invalid QingCode release version')
  const index = a.findIndex((part, index) => part !== b[index])
  return index === -1 ? 0 : Math.sign(a[index]! - b[index]!)
}

export function parseUpdateNotes(body: string): UpdateNotes {
  const lines = body.slice(0, 64 * 1024).replace(/\r\n?/g, '\n').split('\n')
  const text: Record<keyof UpdateNotes, string[]> = { zh: [], en: [] }
  let language: keyof UpdateNotes | undefined
  for (const line of lines) {
    const heading = /^#{1,3}\s*(中文|简体中文|zh(?:-CN)?|English|en(?:-US)?)\s*#*\s*$/i.exec(line)
    if (heading) {
      language = /^(?:en|english)/i.test(heading[1]!) ? 'en' : 'zh'
    } else if (language) {
      text[language].push(line)
    }
  }
  const zh = text.zh.join('\n').trim() || undefined
  const en = text.en.join('\n').trim() || undefined
  if (zh || en) return { zh, en }
  const fallback = lines.join('\n').trim() || undefined
  return fallback && /[\p{Script=Han}]/u.test(fallback) ? { zh: fallback } : { en: fallback }
}

export function updateChecksum(manifest: string, name: string): string | undefined {
  const hashes = new Set(manifest.split(/\r?\n/).flatMap((line) => {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim())
    return match?.[2] === name ? [match[1]!.toLowerCase()] : []
  }))
  return hashes.size === 1 ? hashes.values().next().value : undefined
}

export function isUpdateDownloadHost(host: string, source: UpdateSource): boolean {
  if (source === 'GitHub') return host === 'github.com' || host === 'release-assets.githubusercontent.com'
    || host === 'objects.githubusercontent.com'
  return host === 'gitee.com' || host === 'foruda.gitee.com' || host === 'giteeusercontent.com' || host.endsWith('.giteeusercontent.com')
    || host === 'gitee-objects.oschina.net'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function assetDetails(raw: unknown, name: string, repository: Repository, tag: string): UpdateAsset | undefined {
  const asset = record(raw)
  if (!asset || (asset.name ?? asset.file_name) !== name) return undefined
  const rawUrl = asset.browser_download_url ?? asset.download_url
  if (typeof rawUrl !== 'string') return undefined
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return undefined
  const repoPath = '/' + repository.slug.toLowerCase()
  const path = url.pathname.toLowerCase()
  if (repository.source === 'GitHub') {
    if (url.hostname !== 'github.com' || path !== `${repoPath}/releases/download/${tag}/${name.toLowerCase()}`) return undefined
  } else if (url.hostname !== 'gitee.com' || !(path.startsWith(`${repoPath}/releases/`)
    || path.startsWith(`/api/v5/repos${repoPath}/releases/`))) {
    return undefined
  }
  const digest = typeof asset.digest === 'string' ? asset.digest.replace(/^sha256:/i, '') : asset.sha256
  const sha256 = typeof digest === 'string' && sumPattern.test(digest) ? digest.toLowerCase() : undefined
  const declaredBytes = asset.size ?? asset.file_size
  const size = typeof declaredBytes === 'number' && Number.isSafeInteger(declaredBytes) && declaredBytes > 0
    ? declaredBytes : undefined
  if (size !== undefined && size > maxPackageBytes) return undefined
  return { name, source: repository.source, url: url.href, size, sha256 }
}

async function readOffers(
  repository: Repository, current: string, platform: UpdatePlatform, read: ReadMetadata, allowBeta: boolean,
): Promise<AppUpdate[]> {
  const base = repository.source === 'GitHub' ? 'https://api.github.com/repos' : 'https://gitee.com/api/v5/repos'
  const url = `${base}/${repository.slug}/releases`
  const list = await read(`${url}?per_page=100`)
  if (!Array.isArray(list)) throw new Error('Invalid QingCode release list')
  const candidates = list.flatMap((entry) => {
    const release = record(entry)
    if (!release || release.draft) return []
    const tag = release.tag_name
    if (typeof tag !== 'string' || !tag.startsWith('next-v')) return []
    const version = tag.slice('next-v'.length)
    if (!versionParts(version) || compareUpdateVersions(version, current) <= 0) return []
    if (!allowBeta && (version.includes('-beta.') || release.prerelease)) return []
    return [{ release, tag, version }]
  }).sort((a, b) => compareUpdateVersions(b.version, a.version))

  const windows = platform !== 'android'
  const suffix = platform === 'android' ? 'android.apk' : platform === 'windows-offline' ? 'x64-offline.exe' : 'x64.exe'
  const getOffer = async ({ release, tag, version }: typeof candidates[number]): Promise<AppUpdate | undefined> => {
    const name = `QingCode-Next-${version}-${suffix}`
    const checksum = `SHA256SUMS-${version}.txt`
    const findAsset = (files: unknown[], fileName: string) => files.map((entry) => assetDetails(entry, fileName, repository, tag)).find(Boolean)
    let files = Array.isArray(release.assets) ? release.assets : []
    let asset = findAsset(files, name)
    let manifest = findAsset(files, checksum)
    const id = release.id
    const splitInstaller = () => {
      const matchingParts = Array.from({ length: maxInstallerParts }, (_, index) =>
        findAsset(files, `${name}.part${String(index + 1).padStart(2, '0')}`))
      const parts = matchingParts.filter((part) => part !== undefined)
      // 上传端最后发布整包校验清单。分片必须从 01 连续编号，下载后校验合并内容。
      if (parts.length >= 2 && matchingParts.slice(0, parts.length).every(Boolean)) {
        const declaredBytes = parts.every((part) => part.size !== undefined)
          ? parts.reduce((total, part) => total + part.size!, 0) : undefined
        if (declaredBytes !== undefined && declaredBytes > maxPackageBytes) return undefined
        return { name, source: 'Gitee', url: parts[0]!.url, size: declaredBytes,
          parts: parts.map(({ url, size }) => ({ url, size })) } satisfies UpdateAsset
      }
    }
    if (repository.source === 'Gitee') {
      if (!asset && manifest && windows) asset = splitInstaller()
      if ((!asset || (windows && !asset.sha256 && !manifest)) &&
          Number.isSafeInteger(id) && Number(id) > 0) {
        // 已在发行版列表提供附件时直接使用，旧镜像只有源码归档时再读取附件接口。
        const attachments = await read(`${url}/${id}/attach_files?per_page=100`).catch(() => undefined)
        if (Array.isArray(attachments)) {
          files = [...attachments, ...files]
          manifest = findAsset(files, checksum)
          asset = findAsset(files, name) ?? (manifest && windows ? splitInstaller() : undefined)
        }
      }
    }
    if (!asset) return undefined
    if (windows && !asset.sha256 && !manifest) return undefined
    return {
      version,
      notes: parseUpdateNotes(typeof release.body === 'string' ? release.body : ''),
      assets: [{ ...asset, checksumUrl: manifest?.url }],
    }
  }

  if (repository.source === 'Gitee') {
    // 并行读取最近几个候选版的附件，启动检查最多等两轮网络请求。
    return (await Promise.all(candidates.slice(0, 5).map(getOffer))).filter((offer) => offer !== undefined).slice(0, 1)
  }
  for (const candidate of candidates) {
    const offer = await getOffer(candidate)
    if (offer) return [offer]
  }
  return []
}

export async function findAppUpdate(
  current: string, platform: UpdatePlatform, read: ReadMetadata, gitee = giteeReleaseRepository,
  allowBeta = current.includes('-beta.'),
): Promise<AppUpdate | null> {
  if (!versionParts(current)) return null
  const repositories: Repository[] = [{ source: 'GitHub', slug: githubReleaseRepository }]
  if (platform !== 'windows-offline' && gitee && repositoryPattern.test(gitee)) repositories.push({ source: 'Gitee', slug: gitee })
  const results = await Promise.allSettled(repositories.map((repo) =>
    readOffers(repo, current, platform, read, platform !== 'windows-offline' && allowBeta)))
  const responses = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  if (!responses.length) throw new Error('Could not read QingCode releases')
  const updates = responses.flat().sort((a, b) => compareUpdateVersions(b.version, a.version))
  const latest = updates[0]
  if (!latest) return null
  for (const mirror of updates.slice(1)) {
    if (mirror.version !== latest.version) break
    latest.notes = { zh: latest.notes.zh || mirror.notes.zh, en: latest.notes.en || mirror.notes.en }
    latest.assets.push(...mirror.assets)
  }
  return latest
}
