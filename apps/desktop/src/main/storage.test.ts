import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DAY_MS, DEFAULT_STORAGE, readStoragePolicy } from '../../../../packages/server/src/storagePolicy'
import { createStorage } from './storage'

let root: string
let state: string
const node = 'node-v24.22.3-linux-x64.tar.gz'
const update = 'QingCode-Next-0.0.13-beta.48-x64-offline.exe'
const create = async (name: string, days: number, size = 4) => {
  const file = join(root, name)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, 'data')
  if (size !== 4) await truncate(file, size)
  const date = new Date(Date.now() - days * DAY_MS)
  await utimes(file, date, date)
  return file
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-storage-'))
  state = join(root, 'server')
})
afterEach(async () => rm(root, { recursive: true, force: true }))

it('仅清理过期归档和下载，区分本机预置离线包、活动更新与临时文件', async () => {
  const old = await create('server/run/daemon.log.1', 31)
  const recent = await create('server/run/desktop.log.12-34-1', 8)
  const current = await create('server/run/daemon.log', 60)
  const staged = await create('app-updates/' + update, 10)
  const cached = await create('runtime-downloads/' + node, 8)
  const protectedFiles = await Promise.all(['node-runtime/' + node, 'usage-reports/test.json', 'app-updates/private.exe',
    'server/run/token', 'transfer-cache/qn-server-ABC123/qn-server.cjs.br'].map((file) => create(file, 0)))
  const storage = createStorage(root, state, (file) => file === staged)
  expect((await storage.inspect()).policy).toEqual({ logDays: 30, downloadDays: 7, limitMiB: 1024 })
  expect((await storage.maintain()).freed).toBe(8)
  for (const file of [old, cached]) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(recent, 'utf8')).toBe('data')
  const result = await storage.clean()
  expect(result.freed).toBe(4)
  expect(result.groups.downloads).toEqual({ bytes: 4, removable: 0 })
  for (const file of [...protectedFiles, current, staged]) expect(await readFile(file, 'utf8')).toBe('data')
})

it('保存即生效，超限先删最旧的文件，拒绝越界和不完整的设置', async () => {
  await create('runtime-downloads/' + node, 1, 40 * 1024 * 1024)
  await create('app-updates/' + update, 2, 40 * 1024 * 1024)
  const storage = createStorage(root, state, () => false)
  const policy = { limitMiB: 64, logDays: 180, downloadDays: 30 }
  const result = await storage.save(policy)
  expect(result.freed).toBe(40 * 1024 * 1024)
  expect(await readdir(join(root, 'app-updates'))).toEqual([])
  for (const invalid of [{ logDays: 181 }, { downloadDays: 31 }, { limitMiB: 0 }, { logDays: 1.5 }]) {
    await expect(storage.save({ ...policy, ...invalid })).rejects.toThrow()
  }
  expect(readStoragePolicy(state)).toEqual(policy)
  expect((await storage.maintain()).freed).toBe(0)
})

it('只回收超时的传输残留，不遍历链接或删除未知文件', async () => {
  const target = await create('outside/' + update, 31)
  await symlink(dirname(target), join(root, 'app-updates'), 'junction')
  const expired = await create('transfer-cache/qn-legacy-aBc123/legacy.db', 2)
  const keep = await create('transfer-cache/qn-legacy-aBc123/keep', 2)
  const old = new Date(Date.now() - 2 * DAY_MS)
  await utimes(dirname(expired), old, old)
  const runtime = await create('runtime-downloads/' + node, 1)
  await link(runtime, join(root, 'in-use'))
  const storage = createStorage(root, state, () => false)
  expect((await storage.inspect()).groups.downloads.removable).toBe(0)
  expect((await storage.clean()).freed).toBe(4)
  expect(await readdir(dirname(expired))).toEqual(['keep'])
  for (const file of [keep, target, runtime]) expect(await readFile(file, 'utf8')).toBe('data')
  expect((await storage.inspect()).policy).toEqual(DEFAULT_STORAGE)
})
