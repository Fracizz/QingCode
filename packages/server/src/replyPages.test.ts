import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FsReadResult } from '@qn/protocol'
import { ReplyPages } from './replyPages'
import { fakeCtx } from './workspace/fs/testUtils'

let root: string
let state: string
let pages: ReplyPages
const log = vi.fn()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qn-reply-pages-'))
  state = join(root, 'state')
  pages = new ReplyPages(state, log)
  log.mockReset()
})
afterEach(() => rm(root, { recursive: true, force: true }))

const reply = (itemId?: string, threadId = 'thread') => ({ agent: 'claude', threadId, itemId })
const finish = (itemId: string, path: string, threadId = 'thread') => pages.notification('claude', {
  method: 'item/completed',
  params: { threadId, item: { type: 'agentMessage', id: itemId, text: `说明\n\n[图表](<${path.replace(/\\/g, '/')}> "inline")\n\n结尾` } },
})
const read = (method: 'fs.read' | 'fs.temp.htmlPreview' | 'fs.project.preview', params: Record<string, unknown>) =>
  pages.handlers[method]!(params, fakeCtx().ctx) as Promise<FsReadResult>
const stored = async () => (await readdir(join(state, 'reply-pages')).catch(() => []))

it('原文件改写或清理后，各条回复仍显示当时的内容', async () => {
  const path = join(root, 'page.html')
  await writeFile(path, '<p>第一版</p>')
  finish('a', path)
  await pages.prune()
  await writeFile(path, '<p>第二版</p>')
  finish('b', path)
  await pages.prune()
  await writeFile(path, '<p>之后的改动</p>')

  expect(await read('fs.read', { path, reply: reply('a') })).toMatchObject({ path, content: '<p>第一版</p>', truncated: false })
  expect(await read('fs.read', { path, reply: reply('b') })).toMatchObject({ content: '<p>第二版</p>' })
  // 历史消息的标识可能与实时不同。
  expect(await read('fs.read', { path, reply: reply('other') })).toMatchObject({ content: '<p>第二版</p>' })
  expect((await read('fs.read', { path })).content).toBe('<p>之后的改动</p>')
  expect((await read('fs.read', { path, reply: reply('a', 'another') })).content).toBe('<p>之后的改动</p>')
  expect((await read('fs.read', { path, reply: reply('a') })).sourceMissing).toBeUndefined()

  await rm(path)
  pages = new ReplyPages(state, log)
  expect(await read('fs.read', { path, reply: reply('a') })).toMatchObject({ content: '<p>第一版</p>', sourceMissing: true })
  expect(await read('fs.read', { path, reply: reply('a'), offset: 3, length: 9 })).toMatchObject({ content: '第一版', offset: 3, truncated: true })
  await expect(read('fs.read', { path })).rejects.toMatchObject({ code: 'not_found' })
})

it('副本随对话删除，分叉出的对话保留自己的一份', async () => {
  const path = join(root, 'page.html')
  await writeFile(path, '<p>图表</p>')
  finish('a', path)
  pages.response('claude', { method: 'thread/fork', threadId: 'thread' }, { thread: { id: 'fork' } })
  pages.response('claude', { method: 'thread/fork', threadId: 'thread', ephemeral: true }, { thread: { id: 'side' } })
  finish('side-item', path, 'side')
  await pages.prune()
  await rm(path)
  expect(await stored()).toHaveLength(2)

  pages.notification('claude', { method: 'thread/deleted', params: { threadId: 'thread' } })
  await expect(read('fs.read', { path, reply: reply('a') })).rejects.toMatchObject({ code: 'not_found' })
  expect(await read('fs.read', { path, reply: reply('a', 'fork') })).toMatchObject({ content: '<p>图表</p>' })
  pages.response('claude', { method: 'thread/delete', threadId: 'fork' }, {})
  await pages.prune()
  expect(await stored()).toEqual([])
})

it('手机的读取范围不因副本扩大', async () => {
  const project = join(root, 'project')
  await mkdir(project)
  const path = join(project, 'page.html')
  await writeFile(path, '<p>项目</p>')
  finish('a', path)
  await pages.prune()
  await rm(path)
  expect(await read('fs.project.preview', { root: project, path: 'page.html', reply: reply('a') })).toMatchObject({ content: '<p>项目</p>' })
  expect(await read('fs.temp.htmlPreview', { path, reply: reply('a') })).toMatchObject({ content: '<p>项目</p>' })
  await expect(read('fs.project.preview', { root: project, path: '../project/page.html', reply: reply('a') })).rejects.toMatchObject({ code: 'params' })
})

it.skipIf(process.platform === 'win32')('临时目录之外和经链接保存的网页，手机不能按临时文件读取', async () => {
  const outside = await mkdtemp(join(homedir(), '.qn-reply-pages-'))
  try {
    const path = join(outside, 'page.html')
    const linked = join(root, 'link.html')
    await writeFile(path, '<p>外部</p>')
    await symlink(path, linked)
    finish('a', path)
    finish('b', linked)
    await pages.prune()
    expect(await read('fs.read', { path, reply: reply('a') })).toMatchObject({ content: '<p>外部</p>' })
    await expect(read('fs.temp.htmlPreview', { path, reply: reply('a') })).rejects.toMatchObject({ code: 'permission' })
    await expect(read('fs.temp.htmlPreview', { path: linked, reply: reply('b') })).rejects.toMatchObject({ code: 'permission' })
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

it('跳过过大的文件，超过总量时先清理最久没有新网页的对话', async () => {
  const path = join(root, 'page.html')
  await writeFile(path, 'x'.repeat(2 * 1024 * 1024 + 1))
  finish('a', path)
  await pages.prune()
  expect(await stored()).toEqual([])

  await writeFile(path, 'x'.repeat(600))
  finish('a', path, 'old')
  await pages.prune()
  const [old] = await stored()
  for (const file of await readdir(join(state, 'reply-pages', old!))) await utimes(join(state, 'reply-pages', old!, file), 1, 1)
  finish('b', path, 'new')
  await new ReplyPages(state, log, 1200).prune()
  await pages.prune()
  await new ReplyPages(state, log, 1200).prune()
  expect(await stored()).toHaveLength(1)
  expect(await stored()).not.toContain(old)
  expect(log).not.toHaveBeenCalled()
})
