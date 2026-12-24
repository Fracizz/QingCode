// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Project, Target } from '../../../../shared/backendApi'
import { BackendCallError, call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { HandoffDialog } from './HandoffDialog'
import { findRelatedProjects } from './relatedProjects'
import { handoffMessage, runHandoff } from './runHandoff'
import { transferCode } from './transferCode'

vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(), call: vi.fn(), on: () => () => undefined,
}))
vi.mock('./runHandoff', async (original) => ({ ...await original<typeof import('./runHandoff')>(), runHandoff: vi.fn() }))

const project = (id: string, targetId: string, path: string, extra: Partial<Project> = {}): Project =>
  ({ id, targetId, path, name: id, trusted: true, lastOpenedAt: 0, ...extra })
const source = project('src', 'local', '/src')
const same = project('same', 'a', '/work/app')
const other = project('other', 'a', '/work/other')
const offline = project('offline', 'b', '/work/app')
const remotes: Record<string, string> = {
  '/src': 'git@git.example.com:team/app.git', '/work/app': 'https://git.example.com/team/app', '/work/other': 'https://git.example.com/team/other',
}
const request = { project: source, agent: 'codex' as const, threadId: 't1', title: '修复登录' }
const backend = vi.mocked(call) as unknown as ReturnType<typeof vi.fn>
let host: HTMLElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  const targets = ['local', 'a', 'b'].map((id) => ({ id, name: id, kind: id === 'local' ? 'local' : 'ssh' }) as Target)
  useTargets.setState({ targets, states: { local: { id: 'local', state: 'ready' }, a: { id: 'a', state: 'ready' }, b: { id: 'b', state: 'idle' } } as never })
  backend.mockReset().mockImplementation(async (method: string, params: { method?: string; params?: { cwd: string } }) => {
    if (method === 'projects.list') return [source, same, other, offline, project('hidden', 'a', '/work/app', { hidden: true })]
    if (params.method === 'git.remotes') return { remotes: [{ name: 'origin', url: remotes[params.params!.cwd] }] }
    throw new Error(`unexpected ${method}`)
  })
  vi.mocked(runHandoff).mockReset()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('按远端地址关联其他主机，离线主机沿用上次记录', async () => {
  const lookup = () => findRelatedProjects(source, new AbortController().signal)
  const first = await lookup()
  expect(first.related.map((item) => item.project.id)).toEqual(['same'])
  expect(first.others.map(({ id }) => id)).toEqual(['other'])

  useTargets.setState(({ states }) => ({ states: { ...states, b: { id: 'b', state: 'ready' } as never } }))
  expect((await lookup()).related).toHaveLength(2)
  useTargets.setState(({ states }) => ({ states: { ...states, b: { id: 'b', state: 'idle' } as never } }))
  expect((await lookup()).related.map((item) => [item.project.id, item.ready])).toEqual([['same', true], ['offline', false]])
})

const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.includes(text))!

it('默认选中同一仓库并带上代码，其他项目只迁移对话，失败重试沿用标识', async () => {
  const onClose = vi.fn()
  await act(async () => root.render(<HandoffDialog request={request} onClose={onClose} />))
  await vi.waitFor(() => expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain('same'))

  vi.mocked(runHandoff).mockRejectedValueOnce(new BackendCallError('timeout', '回包超时')).mockResolvedValue(undefined)
  const submit = () => [...document.querySelectorAll<HTMLButtonElement>('button.qn-button')].at(-1)!
  await act(async () => submit().click())
  expect(document.body.textContent).toContain('回包超时')
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => submit().click())
  const [first, second] = vi.mocked(runHandoff).mock.calls.map(([value]) => value)
  expect(first).toMatchObject({ dest: same, withCode: true })
  expect(second!.id).toBe(first!.id)
  expect(onClose).toHaveBeenCalledOnce()

  await act(async () => button('other').click())
  await act(async () => submit().click())
  const third = vi.mocked(runHandoff).mock.calls[2]![0]
  expect(third).toMatchObject({ dest: other, withCode: false })
  expect(third.id).not.toBe(first!.id)
})

it('分块中转后在目标还原，取消时停止并清理两边的数据包', async () => {
  const packed = { size: 5, sha256: 'x', head: 'h', snapshot: 's', branch: 'main', dirty: true, skipped: [] }
  const calls: string[] = []
  const abort = new AbortController()
  const respond = (cancelAt?: number) => backend.mockImplementation(async (_: string, { targetId, method, params }: { targetId: string; method: string; params: { offset: number } }) => {
    calls.push(`${targetId}:${method}${params.offset === undefined ? '' : `@${params.offset}`}`)
    if (method === 'git.handoff.refs') return { commits: ['c'] }
    if (method === 'git.handoff.export') return packed
    if (method === 'git.handoff.read') return { content: 'AA==', length: Math.min(3, 5 - params.offset) }
    if (method === 'git.handoff.write' && params.offset === cancelAt) abort.abort()
    if (method === 'git.handoff.import') return { id: 'w', cwd: '/wt', root: '/work/app', branch: 'qn/w' }
    return {}
  })
  respond()
  const run = (signal: AbortSignal) => transferCode({ id: 'id', source, dest: same, signal, onProgress: () => undefined })
  expect((await run(new AbortController().signal)).worktree.cwd).toBe('/wt')
  expect(calls).toEqual(['a:git.handoff.refs', 'local:git.handoff.export', 'local:git.handoff.read@0', 'a:git.handoff.write@0',
    'local:git.handoff.read@3', 'a:git.handoff.write@3', 'a:git.handoff.import', 'local:git.handoff.drop', 'a:git.handoff.drop'])

  calls.length = 0
  respond(0)
  await expect(run(abort.signal)).rejects.toThrow()
  expect(calls.slice(-2)).toEqual(['local:git.handoff.drop', 'a:git.handoff.drop'])
  expect(calls.some((item) => item.includes('import'))).toBe(false)
})

it('预填说明写明路径变化和没带走的内容', () => {
  const base = { title: '修复登录', host: '本机', sourcePath: '/src', destPath: '/wt' }
  const text = handoffMessage({ ...base, code: { worktree: {} as never,
    package: { size: 1, sha256: '', head: '', snapshot: '', branch: 'feature', dirty: true, skipped: ['auth.json'] } } })
  for (const part of ['修复登录', '本机', '/src', '/wt', 'feature', '未暂存', 'auth.json']) expect(text).toContain(part)
  expect(handoffMessage({ ...base, code: null })).toContain('代码没有随对话迁移')
})
