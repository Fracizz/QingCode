import type { MobileServerCall } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { AppState } from '../store'
import { PROJECT_PREVIEW_MAX_BYTES, READ_CHUNK_BYTES } from '../viewer'
import { createFileViewer } from './fileViewer'

it('终端聊天的 ~/ 用终端目标的 Windows 主目录，展开路径不提示切换工作区', async () => {
  const request = vi.fn().mockResolvedValueOnce({ path: 'C:\\Users\\Alice' })
    .mockResolvedValueOnce({ content: 'ab', size: 4, truncated: true })
    .mockResolvedValueOnce({ content: 'cd', offset: 2, size: 4 })
  const store = createStore<AppState>(() => ({ selectedTargetId: 'local', viewer: null }) as unknown as AppState)
  const { actions } = createFileViewer(store, () => '/repo', request)
  const path = 'C:\\Users\\Alice\\repo\\AGENTS.md'
  await actions.openFile({ path: '~/repo/AGENTS.md', line: 3 }, { targetId: 'ssh', cwd: 'D:\\repo' })
  expect(request.mock.calls[0]).toEqual(['ssh', { method: 'fs.home', params: {} }])
  expect(request.mock.calls[1]).toMatchObject(['ssh', { method: 'fs.read', params: { path } }])
  expect(store.getState().viewer).toMatchObject({ path, line: 3, error: null, notice: null })
  await actions.loadMoreFile()
  expect(request.mock.lastCall).toMatchObject(['ssh', { method: 'fs.read', params: { path, offset: 2 } }])
})

it('等待目标主目录时退出预览不再发起读取', async () => {
  const request = vi.fn().mockResolvedValue({ path: '/home/alice' })
  const store = createStore<AppState>(() => ({ selectedTargetId: 'local', viewer: null }) as unknown as AppState)
  const { actions } = createFileViewer(store, () => '/repo', request)
  const opening = actions.openFile({ path: '~\\repo\\AGENTS.md' })
  actions.closeViewer()
  await opening
  expect(request.mock.calls.map(([, call]) => call.method)).toEqual(['fs.home'])
  expect(store.getState().viewer).toBeNull()
})

it('电脑返回其他工作区的文件时更新路径并提示，续读使用实际路径', async () => {
  const actual = 'D:\\repo-go\\view.go'
  const request = vi.fn(async (_target: string, call: unknown) => {
    const { offset = 0 } = (call as { params: { offset?: number } }).params
    return { path: actual, content: 'ab', encoding: 'utf8', size: 4, offset, length: 2, truncated: offset === 0, binary: false }
  })
  const store = createStore<AppState>(() => ({ selectedTargetId: 'local', viewer: null }) as unknown as AppState)
  const { actions } = createFileViewer(store, () => 'D:\\repo', request)
  await actions.openFile({ path: 'D:/repo/view.go', line: 2 })
  expect(request.mock.lastCall?.[1]).toMatchObject({ params: { path: 'D:/repo/view.go', searchWorktrees: true } })
  expect(store.getState().viewer).toMatchObject({ path: actual, line: 2, error: null, notice: expect.stringContaining('另一个工作区') })
  await actions.loadMoreFile()
  expect(request.mock.lastCall?.[1]).toMatchObject({ params: { path: actual, offset: 2 } })
  expect(store.getState().viewer?.file).toMatchObject({ content: 'abab', truncated: false })

  // 仅分隔符不同时仍是同一个文件。
  await actions.openFile({ path: 'D:/repo-go/view.go' })
  expect(store.getState().viewer?.notice).toBeNull()
})

it('项目预览按字节读完刚好 2 MiB 的文本，文件增长超限时停止读取', async () => {
  let size = PROJECT_PREVIEW_MAX_BYTES
  const request = vi.fn(async (_target: string, call: MobileServerCall) => {
    if (call.method !== 'fs.read') throw new Error('Expected fs.read')
    const { offset = 0, length = READ_CHUNK_BYTES } = call.params
    return { content: 'a'.repeat(length), length, offset, size, mtimeMs: 1, truncated: offset + length < size }
  })
  const store = createStore<AppState>(() => ({ viewer: null }) as unknown as AppState)
  const { actions } = createFileViewer(store, () => '/repo', request)
  const source = { project: { id: 'repo', targetId: 'ssh', name: 'repo', path: '/repo', lastOpenedAt: 0 } }
  await actions.openFile({ path: '/repo/README.md' }, source)
  expect(store.getState().viewer?.file).toMatchObject({ size, length: size, truncated: false })
  expect(request.mock.calls.map(([, call]) => call.method === 'fs.read' ? call.params.offset ?? 0 : null)).toEqual(
    [0, READ_CHUNK_BYTES, 2 * READ_CHUNK_BYTES, 3 * READ_CHUNK_BYTES],
  )

  size += 1
  request.mockClear()
  await actions.openFile({ path: '/repo/README.md' }, source)
  await actions.loadMoreFile()
  expect(store.getState().viewer?.file).toMatchObject({ size, content: '' })
  expect(request).toHaveBeenCalledTimes(1)
})
