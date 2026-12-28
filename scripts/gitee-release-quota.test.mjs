import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listGiteeReleaseItems } from './gitee-release-client.mjs'
import { ensureGiteeReleaseCapacity } from './gitee-release-quota.mjs'

function mirror(version, id, split = false) {
  const windows = `QingCode-Next-${version}-x64.exe`
  const apk = { id: 3, name: `QingCode-Next-${version}-android.apk`, size: 10 }
  const manifest = { id: 4, name: `SHA256SUMS-${version}.txt`, size: 1 }
  const installer = { id: 1, name: windows, size: 190 }
  return {
    release: { id, tag_name: `next-v${version}` },
    files: [...(split ? [
      { id: 1, name: `${windows}.part01`, size: 100 },
      { id: 2, name: `${windows}.part02`, size: 90 },
    ] : [installer]), apk, manifest],
    backup: [installer, apk, manifest],
  }
}

function fixture(entries) {
  const deleted = []
  const checked = []
  async function request(path, { method } = {}) {
    if (path === '/releases?per_page=100&page=1') return entries.map(({ release }) => release)
    const match = /^\/releases\/(\d+)\/attach_files(?:\?per_page=100&page=1|\/(\d+))$/.exec(path)
    assert.ok(match, path)
    const entry = entries.find(({ release }) => release.id === Number(match[1]))
    assert.ok(entry, path)
    if (method !== 'DELETE') return entry.files
    const id = Number(match[2])
    assert.ok(entry.files.some((file) => file.id === id), path)
    entry.files = entry.files.filter((file) => file.id !== id)
    deleted.push([entry.release.id, id])
  }
  function readBackup(tag) {
    checked.push(tag)
    return entries.find(({ release }) => release.tag_name === tag)?.backup ?? []
  }
  return { request, readBackup, deleted, checked }
}

test('enumerates more than one Gitee page', async () => {
  const pages = [
    Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })),
    [{ id: 101 }],
  ]
  const items = await listGiteeReleaseItems(async (path) => {
    const page = new URL(path, 'https://gitee.com').searchParams.get('page')
    return pages[Number(page) - 1]
  }, '/releases')
  assert.equal(items.length, 101)
  assert.equal(items.at(-1).id, 101)
})

test('clears the oldest backed-up mirror and keeps the latest complete stable and Beta', async () => {
  const oldest = mirror('0.0.7', 1, true)
  const unknown = { id: 9, name: 'manual-note.pdf', size: 5 }
  oldest.files.push(unknown)
  const beta = mirror('0.0.12-beta.2', 2)
  const stable = mirror('0.0.11', 3)
  const legacy = { release: { id: 4, tag_name: 'v0.1.23' }, files: [{ id: 1, name: 'legacy.zip', size: 50 }] }
  const { request, readBackup, deleted, checked } = fixture([stable, legacy, oldest, beta])
  await ensureGiteeReleaseCapacity(request, { tag: 'next-v0.0.13', additionalBytes: 100, budgetBytes: 570, readBackup })
  assert.deepEqual(checked, ['next-v0.0.7'])
  assert.deepEqual(deleted, [[1, 1], [1, 2], [1, 3]])
  assert.deepEqual(oldest.files, [oldest.backup[2], unknown])
})

test('makes no deletions if verified backups cannot cover the deficit or the backfill is older', async () => {
  const oldest = mirror('0.0.6', 1)
  const newer = mirror('0.0.10', 2)
  const stable = mirror('0.0.11', 3)
  oldest.backup = [oldest.backup[1]]
  const { request, readBackup, deleted, checked } = fixture([newer, oldest, stable])
  await assert.rejects(ensureGiteeReleaseCapacity(request, {
    tag: 'next-v0.0.7', additionalBytes: 100, budgetBytes: 600, readBackup,
  }), /need 93 more bytes/)
  assert.deepEqual(checked, ['next-v0.0.6'])
  assert.deepEqual(deleted, [])
})

test('accounts for a replacement without pruning and can finish an interrupted cleanup', async () => {
  const oldest = mirror('0.0.7', 1, true)
  // 清理先移除清单，因此中途重试时可能只剩一片。
  oldest.files = [oldest.files[1]]
  const current = mirror('0.0.13', 2)
  const { request, readBackup, deleted, checked } = fixture([oldest, current])
  await ensureGiteeReleaseCapacity(request, {
    tag: current.release.tag_name, additionalBytes: 200, replacedReleaseId: 2, budgetBytes: 300, readBackup,
  })
  assert.deepEqual(checked, [])
  await ensureGiteeReleaseCapacity(request, {
    tag: 'next-v0.0.14', additionalBytes: 200, budgetBytes: 450, readBackup,
  })
  assert.deepEqual(deleted, [[1, 2]])
})
