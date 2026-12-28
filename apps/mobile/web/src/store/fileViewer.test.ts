import { expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { AppState } from '../store'
import { createFileViewer } from './fileViewer'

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
