import { SANDBOX_DOWNLOAD_ID } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { checkRpcWhitelist } from './gatewayPolicy'
import { RouterError } from '../router'
import { mobileProjectFiles, mobileProjectPreview } from './projectAccess'

it('使用电脑保存的项目根目录和目标，忽略手机传入的覆盖项', async () => {
  const invoke = vi.fn(async (method: string) => method === 'projects.list'
    ? [{ id: 'one', targetId: 'local', path: '/saved' }]
    : {})
  await mobileProjectFiles(invoke, 'mobile.files.read', {
    projectId: 'one', targetId: 'local', root: '/other', path: 'src/a.ts', offset: 4, length: 8, version: '1',
  })
  expect(invoke).toHaveBeenLastCalledWith('server.req', {
    targetId: 'local', method: 'fs.project.read',
    params: { root: '/saved', path: 'src/a.ts', offset: 4, length: 8, version: '1' },
  })
  await expect(mobileProjectFiles(invoke, 'mobile.files.list', {
    projectId: 'one', targetId: 'other',
  })).rejects.toMatchObject({ code: 'not_found' })
})

it('网关取消标识按配对设备和项目隔离，且只开放受限入口', async () => {
  const invoke = vi.fn(async (method: string, params: unknown) => method === 'projects.list'
    ? [{ id: 'one', targetId: 'local', path: '/saved' }]
    : params)
  const request = { projectId: 'one', targetId: 'local', searchId: 'same-client-id' }
  const search = await mobileProjectFiles(invoke, 'mobile.files.search', { ...request, query: 'Demo' }, 'device-a') as {
    params: { searchId: string }
  }
  expect(search).toMatchObject({ targetId: 'local', method: 'fs.project.search', params: { root: '/saved', query: 'Demo' } })
  expect(search.params.searchId).toMatch(/^[a-f0-9]{64}$/)
  await expect(mobileProjectFiles(invoke, 'mobile.files.searchCancel', request, 'device-a')).resolves.toEqual({
    targetId: 'local', method: 'fs.project.searchCancel', params: { searchId: search.params.searchId },
  })
  expect(await mobileProjectFiles(invoke, 'mobile.files.searchCancel', request, 'device-b')).not.toMatchObject({
    params: { searchId: search.params.searchId },
  })
  expect(checkRpcWhitelist('mobile.files.searchCancel', request)).toMatchObject({ ok: true })
  expect(checkRpcWhitelist('server.req', { method: 'fs.project.searchCancel' })).toMatchObject({ ok: false, code: 'forbidden' })
})

function legacyTarget(root: string, read: (params: Record<string, unknown>) => unknown) {
  return vi.fn(async (method: string, raw: unknown) => {
    if (method === 'projects.list') return [{ id: 'one', targetId: 'local', path: root }]
    const request = raw as { method: string; params: Record<string, unknown> }
    if (request.method === 'fs.project.preview') throw new RouterError('method', '未知方法: fs.project.preview')
    return read(request.params)
  })
}

function fileChunk(data: Buffer, params: Record<string, unknown>, version = 'same-file') {
  const offset = Number(params.offset)
  const chunk = data.subarray(offset, offset + Number(params.length))
  return { content: chunk.toString('base64'), length: chunk.length, size: data.length, version }
}

it('旧服务通过带版本的项目分块预览文本，续读保留多字节字符', async () => {
  const chunkSize = 256 * 1024
  const text = 'a'.repeat(chunkSize - 1)
  const data = Buffer.from(text + '你🙂')
  const read = vi.fn((params: Record<string, unknown>) => fileChunk(data, params))
  const invoke = legacyTarget('/saved', read)
  const path = '/saved/src/a.txt'
  await expect(mobileProjectPreview(invoke, { targetId: 'local', params: { path, length: chunkSize + 1 } }))
    .resolves.toMatchObject({ path, content: text, offset: 0, length: chunkSize - 1, truncated: true })
  expect(read.mock.calls.map(([p]) => p)).toEqual([
    { root: '/saved', path: 'src/a.txt', offset: 0, length: chunkSize, version: undefined },
    { root: '/saved', path: 'src/a.txt', offset: chunkSize, length: 1, version: 'same-file' },
  ])
  await expect(mobileProjectPreview(invoke, { targetId: 'local', params: { path, offset: chunkSize - 1 } }))
    .resolves.toMatchObject({ path, content: '你🙂', offset: chunkSize - 1, length: 7, truncated: false })
})

it('旧 Windows 服务先核对真实目录项，再预览图片并阻止凭据别名', async () => {
  const data = Buffer.from([0, 1, 255])
  const invoke = legacyTarget('D:\\project', (params) => params.hidden
    ? { entries: [{ name: 'a.png', kind: 'file' }, { name: 'auth.json', kind: 'file' }] }
    : fileChunk(data, params))
  const path = 'D:\\project\\src\\A.png'
  await expect(mobileProjectPreview(invoke, { targetId: 'local', params: { path, encoding: 'base64' } }))
    .resolves.toMatchObject({ path, encoding: 'base64', content: 'AAH/' })
  expect(invoke).toHaveBeenNthCalledWith(3, 'server.req', {
    targetId: 'local', method: 'fs.project.list', params: { root: 'D:\\project', path: 'src', hidden: true },
  })
  for (const name of ['auth.json', 'auth.json.', 'AUTH~1.JSO', '.credentials.json']) {
    invoke.mockClear()
    await expect(mobileProjectPreview(invoke, { targetId: 'local', params: { path: 'D:\\project\\src\\' + name } }))
      .rejects.toMatchObject({ code: 'permission' })
    expect(invoke).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'fs.project.read' }))
  }
})

it('文件变化和新版服务拒绝访问时不换文件读取', async () => {
  const path = '/saved/a.png'
  const params = { path, encoding: 'base64' }
  const data = Buffer.alloc(256 * 1024 + 1)
  const legacy = legacyTarget('/saved', (p) => fileChunk(data, p, p.offset === 0 ? 'before' : 'after'))
  await expect(mobileProjectPreview(legacy, { targetId: 'local', params }))
    .rejects.toMatchObject({ code: 'conflict' })

  const modern = vi.fn(async (method: string) => {
    if (method === 'projects.list') return [{ targetId: 'local', path: '/saved' }]
    throw new RouterError('permission', '无法访问此路径')
  })
  await expect(mobileProjectPreview(modern, { targetId: 'local', params }))
    .rejects.toMatchObject({ code: 'permission' })
  expect(modern).toHaveBeenCalledTimes(2)
})

it('沙箱预览和下载限定在固定根目录，禁止越界、列目录和搜索', async () => {
  const invoke = vi.fn().mockResolvedValue({ content: 'abc' })
  const targetId = 'local'
  const request = { targetId, projectId: SANDBOX_DOWNLOAD_ID, root: '/other', path: 'sub/test.md' }
  await mobileProjectPreview(invoke, { targetId, params: { path: '/mnt/data/sub/test.md', length: 100 } })
  expect(invoke).toHaveBeenCalledWith('server.req', {
    targetId, method: 'fs.project.preview', params: { root: '/mnt/data', path: request.path, length: 100 },
  })
  await mobileProjectFiles(invoke, 'mobile.files.read', { ...request, offset: 5, length: 4, version: '1' })
  expect(invoke).toHaveBeenLastCalledWith('server.req', {
    targetId, method: 'fs.project.read', params: { root: '/mnt/data', path: request.path, offset: 5, length: 4, version: '1' },
  })
  for (const method of ['mobile.files.list', 'mobile.files.search'] as const) {
    await expect(mobileProjectFiles(invoke, method, request)).rejects.toMatchObject({ code: 'forbidden' })
  }
  for (const path of ['../out', '/etc/test', 'sub/../out', 'sub\\out']) {
    await expect(mobileProjectFiles(invoke, 'mobile.files.read', { ...request, path })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(mobileProjectPreview(invoke, { targetId, params: { path: '/mnt/data/' + path } })).rejects.toMatchObject({ code: 'forbidden' })
  }
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('项目中没有该文件时读取同仓库其他工作区，范围仍限于已添加的项目', async () => {
  const projects = [{ id: 'one', targetId: 'local', path: 'D:\\repo' }, { id: 'two', targetId: 'local', path: 'D:\\repo-go' }]
  const actual = 'D:\\repo-go\\agent\\view.go'
  const invokeWith = (saved: unknown[]) => vi.fn(async (method: string, raw: unknown) => {
    if (method === 'projects.list') return saved
    const request = raw as { method: string; params: Record<string, unknown> }
    if (request.method === 'git.worktree.locate') return { path: actual, root: 'D:\\repo-go' }
    if (request.params.root !== 'D:\\repo-go') throw new RouterError('not_found', '文件不存在')
    return { path: 'real', content: 'go' }
  })
  const path = 'D:/repo/agent/view.go'
  const read = (saved: unknown[], searchWorktrees?: boolean) =>
    mobileProjectPreview(invokeWith(saved), { targetId: 'local', params: { path, searchWorktrees } })
  await expect(read(projects, true)).resolves.toEqual({ path: actual, content: 'go' })
  await expect(read(projects)).rejects.toMatchObject({ code: 'not_found' })
  await expect(read(projects.slice(0, 1), true)).rejects.toMatchObject({ code: 'forbidden', message: expect.stringContaining('D:\\repo-go') })
})

it('项目外只放行技能目录中的说明文件', async () => {
  const invoke = vi.fn(async (method: string, _params: unknown): Promise<unknown> => method === 'projects.list'
    ? [{ id: 'one', targetId: 'local', path: '/saved' }] : { content: '# skill' })
  const preview = (path: string, extra = {}) => mobileProjectPreview(invoke, { targetId: 'local', params: { path, ...extra } })
  for (const [path, root, file] of [
    ['C:\\Users\\me\\.claude\\skills\\commit-push\\SKILL.md', 'C:\\Users\\me\\.claude\\skills\\commit-push', 'SKILL.md'],
    ['/home/me/.codex/skills/.system/plan/SKILL.md', '/home/me/.codex/skills/.system/plan', 'SKILL.md'],
    ['/opt/claude-config/skills/a/SKILL.md', '/opt/claude-config/skills/a', 'SKILL.md'],
    ['/home/me/.claude/commands/git/sync.md', '/home/me/.claude/commands/git', 'sync.md'],
  ] as const) {
    await expect(preview(path)).resolves.toEqual({ path, content: '# skill' })
    expect(invoke).toHaveBeenLastCalledWith('server.req', {
      targetId: 'local', method: 'fs.project.preview', params: { root, path: file },
    })
  }
  invoke.mockClear()
  for (const path of [
    '/home/me/.claude/settings.json', '/home/me/.claude/CLAUDE.md', '/home/me/.claude/skills/a/key.txt',
    '/home/me/.claude/skills/../projects/note.md', '/home/me/skills/note.md', '/home/me/SKILL.md', '.claude/skills/a/SKILL.md',
  ]) await expect(preview(path)).rejects.toMatchObject({ code: 'forbidden' })
  await expect(preview('/home/me/.claude/skills/a/SKILL.md', { encoding: 'base64' })).rejects.toMatchObject({ code: 'forbidden' })
  expect(invoke).not.toHaveBeenCalledWith('server.req', expect.anything())
})

it('读取回复中的网页时转交所在回复，读取范围仍由网关决定', async () => {
  const reply = { agent: 'claude', threadId: 'thread', itemId: 'item' }
  const invoke = vi.fn(async (method: string, _params: unknown) => method === 'projects.list'
    ? [{ id: 'one', targetId: 'local', path: '/saved' }] : { path: 'x', content: '' })
  const open = (path: string) => mobileProjectPreview(invoke, { targetId: 'local', params: { path, reply } })
  await open('/saved/page.html')
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'fs.project.preview',
    params: { root: '/saved', path: 'page.html', reply } })
  await open('/tmp/page.html')
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'fs.temp.htmlPreview',
    params: { path: '/tmp/page.html', reply } })
  await expect(open('/etc/hosts')).rejects.toMatchObject({ code: 'forbidden' })
})
