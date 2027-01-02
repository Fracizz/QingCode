// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ManagedGitWorktree, WorktreeCleanupCheck } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { BackendCallError } from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useRunStore } from '../run'
import { serverCall } from './serverCall'
import { WorktreeDialog } from './WorktreeDialog'

vi.mock('./serverCall', () => ({ serverCall: vi.fn(), onServerEvt: () => () => undefined }))

const project: Project = { id: 'project', targetId: 'ssh', path: '/repo', name: 'Demo', trusted: true, lastOpenedAt: 0 }
const calls = vi.mocked(serverCall)
const callsTo = (method: string) => calls.mock.calls.filter((call) => call[1] === method).map((call) => call[2])
type Handler = (params: never) => unknown
const respond = (handlers: Record<string, Handler>) => calls.mockImplementation(async (_target, method, params) => {
  const handler = handlers[method]
  if (handler) return await handler(params as never) as never
  throw new BackendCallError(method === 'fs.read' ? 'not_found' : 'method', method)
})
const button = (text: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === text)!

let close: () => Promise<void>
async function open() {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onNewDraft = vi.fn().mockResolvedValue(true)
  const onClose = vi.fn()
  close = async () => {
    await act(() => root.unmount())
    host.remove()
  }
  await act(() => root.render(<WorktreeDialog project={project} onClose={onClose} onNewDraft={onNewDraft} />))
  return { onNewDraft, onClose, submit: document.querySelector<HTMLButtonElement>('form button[type="submit"]')! }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  useRunStore.setState({ targets: {} })
  useCodex.setState({ notice: null })
})
afterEach(async () => {
  await close()
  calls.mockReset()
  vi.unstubAllGlobals()
})

it('创建回包丢失时重用同一请求，并用独立工作区准备新对话', async () => {
  let worktree: ManagedGitWorktree | undefined
  let lost = true
  respond({
    'git.worktree.list': () => ({ worktrees: [] }),
    'git.worktree.create': ({ id }: { id: string }) => {
      if (lost) { lost = false; throw new Error('回包超时') }
      return worktree = { id, cwd: '/isolated', root: project.path, branch: `qn/${id}`, projectCwd: '/isolated/nested' }
    },
  })
  const { onNewDraft, onClose, submit } = await open()
  expect(submit.disabled).toBe(false)
  await act(() => submit.click())
  expect(document.body.textContent).toContain('回包超时')
  expect(onNewDraft).not.toHaveBeenCalled()
  await act(() => submit.click())
  const [first, second] = callsTo('git.worktree.create')
  expect(first).toEqual(second)
  expect(onNewDraft).toHaveBeenCalledExactlyOnceWith(worktree, undefined)
  expect(onClose).toHaveBeenCalledOnce()
  expect(callsTo('run.start')).toEqual([])
})

const setupFile = JSON.stringify({ configs: [
  { id: 'dev', name: 'Dev', tasks: [{ id: 'a', type: 'command', target: 'pnpm dev' }] },
  { id: 'setup', name: 'Setup', runOnWorktreeCreate: true, tasks: [{ id: 'b', type: 'command', target: 'pnpm install', env: { CI: '1' } }] },
] })
const withSetup = (exitCode: number) => {
  let started = false
  respond({
    'git.worktree.list': () => ({ worktrees: [] }),
    'git.worktree.create': ({ id }: { id: string }) => ({ id, cwd: '/isolated', root: project.path, branch: `qn/${id}`, projectCwd: '/isolated/nested' }),
    'fs.read': ({ path }: { path: string }) => {
      if (path !== '/repo/.qingcode/run.json') throw new BackendCallError('not_found', path)
      return { content: setupFile, mtimeMs: 1 }
    },
    'run.list': () => ({ platform: 'linux', runs: started
      ? [{ runId: 'r1', label: 'Setup', cwd: '/isolated/nested', workdir: '/isolated/nested', command: 'pnpm install', pid: 1, startedAt: 0, endedAt: 1, exitCode, lastSeq: 0 }]
      : [] }),
    'run.output': () => ({ chunks: [], truncated: false }),
    'run.start': () => { started = true; return { runId: 'r1', pid: 1 } },
  })
}

it('shows the setup commands, then runs them in the new worktree and reports a failure', async () => {
  withSetup(1)
  const { submit } = await open()
  expect(document.body.textContent).toContain('pnpm install')
  expect(document.body.textContent).not.toContain('pnpm dev')
  await act(() => submit.click())
  expect(callsTo('run.start')).toEqual([{ cwd: '/isolated/nested', key: 'setup/b', label: 'Setup',
    task: { type: 'command', target: 'pnpm install', env: { CI: '1', QN_PROJECT_ROOT: '/repo' } } }])
  await vi.waitFor(() => expect(useCodex.getState().notice).toContain('初始化失败：Setup'))
})

it('does not run setup commands when the user turns them off', async () => {
  withSetup(0)
  const { submit, onClose } = await open()
  await act(() => document.querySelector<HTMLButtonElement>('button[role="checkbox"]')!.click())
  await act(() => submit.click())
  expect(onClose).toHaveBeenCalledOnce()
  expect(callsTo('run.start')).toEqual([])
})

const row: ManagedGitWorktree = { id: 'w1', cwd: '/isolated', root: '/repo', branch: 'qn/w1' }
it.each([
  ['lists ignored files before deleting them', { changed: false, ignored: ['.env', 'node_modules'], ignoredTotal: 60, confirmation: 'hash' }, { discardIgnored: 'hash' }],
  ['removes a clean worktree without the discard flag', { changed: false, ignored: [], ignoredTotal: 0, confirmation: 'hash' }, {}],
  ['still removes a worktree on a server without the check', null, {}],
] satisfies [string, WorktreeCleanupCheck | null, object][])('%s', async (_name, check, extra) => {
  respond({ 'git.worktree.list': () => ({ worktrees: [row] }), 'git.worktree.remove': () => ({}),
    ...(check ? { 'git.worktree.cleanupCheck': () => check } : {}) })
  await open()
  await act(() => button('清理').click())
  expect(callsTo('git.worktree.remove')).toEqual([])
  if (check?.ignoredTotal) expect(document.body.textContent).toMatch(/\.env.*node_modules.*58/)
  else expect(document.body.textContent).not.toContain('永久删除')
  await act(() => button('确认清理').click())
  expect(callsTo('git.worktree.remove')).toEqual([{ cwd: '/repo', id: 'w1', ...extra }])
  expect(document.body.textContent).not.toContain('qn/w1')
})

it('does not offer removal while uncommitted work exists', async () => {
  respond({ 'git.worktree.list': () => ({ worktrees: [row] }),
    'git.worktree.cleanupCheck': () => ({ changed: true, ignored: [], ignoredTotal: 0, confirmation: 'hash' }) })
  await open()
  await act(() => button('清理').click())
  expect(document.body.textContent).toContain('未提交的改动')
  expect(button('确认清理')).toBeUndefined()
})
