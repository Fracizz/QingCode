// 一次性清理：Gitee 附件配额 1 GB 已满，旧版附件在 GitHub 有同名同大小备份时才删除。
import { appendFileSync } from 'node:fs'

const repository = process.env.QINGCODE_GITEE_RELEASE_REPOSITORY
const token = process.env.GITEE_ACCESS_TOKEN
const apply = process.argv.includes('--apply')
if (!repository || !token) throw new Error('Missing Gitee configuration')

const oldTags = ['v0.1.4', 'v0.1.5', 'v0.1.13-beta.2', 'v0.1.14-beta.12', 'v0.1.14-beta.14', 'v0.1.16',
  'v0.1.17-beta.3', 'v0.1.17', 'v0.1.19-beta.9', 'v0.1.20', 'v0.1.21-beta.36', 'v0.1.21-beta.52']
// 这个版本只有 4 个残缺分片，缺 02、04 和校验清单，从未能安装。
const brokenTag = 'next-v0.0.5-beta.49'
const brokenName = /^QingCode-Next-0\.0\.5-beta\.49-x64\.exe\.part0[1356]$/

const api = `https://gitee.com/api/v5/repos/${repository}`
async function gitee(path, method = 'GET') {
  const url = new URL(api + path)
  url.searchParams.set('access_token', token)
  const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`Gitee ${method} ${path} failed (HTTP ${response.status})`)
  return method === 'DELETE' ? undefined : response.json()
}

const planned = []
for (const tag of [brokenTag, ...oldTags]) {
  const release = await gitee(`/releases/tags/${encodeURIComponent(tag)}`)
  if (release?.tag_name !== tag || !Number.isSafeInteger(release.id)) throw new Error(`Unexpected Gitee release for ${tag}`)
  const attachments = await gitee(`/releases/${release.id}/attach_files?per_page=100`)
  let backups = []
  if (tag !== brokenTag) {
    const response = await fetch(`https://api.github.com/repos/Fracizz/QingCode/releases/tags/${tag}`, {
      headers: { Authorization: `Bearer ${process.env.GH_TOKEN}` }, signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`GitHub release ${tag} unavailable (HTTP ${response.status})`)
    backups = (await response.json()).assets.filter((asset) => asset.state === 'uploaded')
  }
  for (const { id, name, size } of attachments) {
    const removable = tag === brokenTag ? brokenName.test(name)
      : backups.some((asset) => asset.name === name && asset.size === size)
    console.log(`${removable ? 'DELETE' : 'KEEP  '} ${tag} ${id} ${name} ${size}`)
    if (removable) planned.push({ path: `/releases/${release.id}/attach_files/${id}`, size })
  }
}
const mib = (planned.reduce((total, { size }) => total + size, 0) / 1048576).toFixed(1)
const summary = `${apply ? 'Deleting' : 'Would delete'} ${planned.length} attachments, ${mib} MiB`
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
if (apply) {
  for (const { path } of planned) await gitee(path, 'DELETE')
  console.log('Done')
}
