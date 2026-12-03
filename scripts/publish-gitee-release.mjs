import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const [tag, directory] = process.argv.slice(2)
const repository = process.env.QINGCODE_GITEE_RELEASE_REPOSITORY?.trim()
const token = process.env.GITEE_ACCESS_TOKEN
const version = /^next-v(\d+\.\d+\.\d+(?:-beta\.\d+)?)$/.exec(tag ?? '')?.[1]
if (!version || !directory || !repository || !/^\w[\w.-]*\/\w[\w.-]*$/.test(repository) || !token?.trim()) {
  console.error('Usage: configure QINGCODE_GITEE_RELEASE_REPOSITORY and GITEE_ACCESS_TOKEN, then run node scripts/publish-gitee-release.mjs <next-v…> <asset-directory>')
  process.exit(1)
}

const api = `https://gitee.com/api/v5/repos/${repository}`
const partBytes = 90 * 1024 * 1024
const maxInstallerBytes = 512 * 1024 * 1024
const notes = await readFile(new URL(`../docs/release-notes/${tag}.md`, import.meta.url), 'utf8')

async function request(path, { json, file, allowMissing = false } = {}) {
  const url = new URL(api + path)
  const headers = { Accept: 'application/json' }
  let body
  if (file) {
    body = new FormData()
    body.set('access_token', token)
    body.set('file', await openAsBlob(file), basename(file))
  } else {
    // 沿用归档发行流程使用的 Gitee v5 认证和表单格式，错误仅报告不含令牌的路径。
    url.searchParams.set('access_token', token)
    if (json) body = new URLSearchParams(Object.entries(json))
  }
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', headers, body,
    redirect: 'error', signal: AbortSignal.timeout(file ? 600_000 : 30_000),
  })
  if (response.status === 404 && allowMissing) return undefined
  if (!response.ok) throw new Error(`Gitee ${body ? 'POST' : 'GET'} ${path} failed (HTTP ${response.status})`)
  return response.json()
}

async function verifyPackage(file, manifest) {
  const name = basename(file)
  const matches = manifest.split(/\r?\n/).map((line) => /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim()))
    .filter((match) => match?.[2] === name)
  if (matches.length !== 1) throw new Error(`Missing unique checksum for ${name}`)
  const { size } = await stat(file)
  if (size <= 0 || size > maxInstallerBytes) throw new Error(`Invalid package size for ${name}`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== matches[0][1].toLowerCase()) throw new Error(`Checksum mismatch for ${name}`)
  return size
}

function verifyMirrorTag() {
  const ref = `refs/tags/${tag}`
  const flags = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }
  const expected = execFileSync('git', ['rev-parse', '--verify', ref], flags).trim()
  const remote = execFileSync('git', ['ls-remote', '--refs', `https://gitee.com/${repository}.git`, ref], {
    ...flags, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
  if (remote !== `${expected}\t${ref}`) throw new Error(`Push the matching ${tag} tag to the public Gitee mirror before publishing`)
  return execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], flags).trim()
}

async function main() {
  const windows = join(directory, `QingCode-Next-${version}-x64.exe`)
  const android = join(directory, `QingCode-Next-${version}-android.apk`)
  const manifestFile = join(directory, `SHA256SUMS-${version}.txt`)
  const manifest = await readFile(manifestFile, 'utf8')
  const [windowsSize, androidSize] = await Promise.all([verifyPackage(windows, manifest), verifyPackage(android, manifest)])
  if (androidSize > partBytes) throw new Error('Android APK exceeds the supported Gitee attachment size')
  const revision = verifyMirrorTag()

  const staging = await mkdtemp(join(tmpdir(), 'qn-gitee-release-'))
  try {
    const files = []
    if (windowsSize <= partBytes) files.push(windows)
    else {
      // Gitee 普通仓库限制单附件大小。每个分片是原安装包的一段，校验清单保留整包摘要。
      for (let start = 0, index = 1; start < windowsSize; start += partBytes, index++) {
        const file = join(staging, `${basename(windows)}.part${String(index).padStart(2, '0')}`)
        await pipeline(createReadStream(windows, { start, end: Math.min(start + partBytes, windowsSize) - 1 }),
          createWriteStream(file, { flags: 'wx' }))
        files.push(file)
      }
    }
    const release = await request(`/releases/tags/${encodeURIComponent(tag)}`, { allowMissing: true }) ??
      await request('/releases', { json: {
        tag_name: tag, name: `QingCode Next ${version}`, body: notes,
        prerelease: version.includes('-beta.'), target_commitish: revision,
      } })
    if (release.tag_name !== tag || !Number.isSafeInteger(release.id) || release.id <= 0) throw new Error('Invalid Gitee release response')
    const endpoint = `/releases/${release.id}/attach_files`
    const existing = await request(`${endpoint}?per_page=100`)
    if (!Array.isArray(existing)) throw new Error('Invalid Gitee attachment list')
    // 最后上传清单。即使上传中止，客户端也只会提供已具备整包校验依据的 Windows 更新。
    for (const file of [...files, android, manifestFile]) {
      const name = basename(file)
      const { size } = await stat(file)
      const prior = existing.find((attachment) => attachment.name === name)
      if (prior && prior.size !== size) throw new Error(`Gitee already holds a different attachment named ${name}`)
      if (!prior) {
        console.log(`Uploading ${name} to Gitee`)
        const uploaded = await request(endpoint, { file })
        if (uploaded.name !== name || uploaded.size !== size) throw new Error(`Gitee did not confirm upload of ${name}`)
      }
      console.log(`Gitee: ${name} (${size} bytes)`)
    }
    console.log(`https://gitee.com/${repository}/releases/tag/${tag}`)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Gitee release failed')
  process.exitCode = 1
})
