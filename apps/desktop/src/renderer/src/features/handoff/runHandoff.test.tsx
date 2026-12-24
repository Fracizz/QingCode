// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Project, Target } from '../../../../shared/backendApi'
import { useChatDraft } from '../../components/useChatDraft'
import { sessionKey } from '../../lib/agents'
import { call } from '../../lib/backend'
import { composerDraftKey, useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { runHandoff } from './runHandoff'

vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(), call: vi.fn(), on: () => () => undefined,
}))

it('迁移后停在新工作区的草稿，预填说明和完整记录，不自动发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const source: Project = { id: 'src', targetId: 'local', path: '/src', name: 'app', trusted: true, lastOpenedAt: 0 }
  const dest: Project = { ...source, id: 'dest', targetId: 'a', path: '/work/app' }
  const targets = [{ id: 'local', name: '本机', kind: 'local' }, { id: 'a', name: 'a', kind: 'ssh' }] as Target[]
  useTargets.setState({ targets, states: { local: { id: 'local', state: 'ready' }, a: { id: 'a', state: 'ready' } } as never })
  const methods: string[] = []
  let uploaded = ''
  let saved: Project | undefined
  const backend = vi.mocked(call) as unknown as ReturnType<typeof vi.fn>
  backend.mockImplementation(async (name: string, params: Record<string, unknown>) => {
    if (name === 'projects.save') return saved = { ...dest, id: 'wt', path: params.path as string, name: params.name as string }
    if (name === 'projects.list') return [dest, ...(saved ? [saved] : [])]
    if (name !== 'server.req') return undefined
    const method = params.method as string
    methods.push(`${String(params.targetId)}:${method}`)
    if (method === 'git.handoff.refs') return { commits: ['c'] }
    if (method === 'git.handoff.export') return { size: 1, sha256: 'x', head: 'h', snapshot: 's', branch: 'feature', dirty: true, skipped: [] }
    if (method === 'git.handoff.read') return { content: 'AA==', length: 1 }
    if (method === 'git.handoff.import') return { id: 'w', cwd: '/state/worktrees/w', root: '/work/app', branch: 'qn/w' }
    if (method === 'fs.home') return { path: '/home/u', home: '/home/u' }
    if (method === 'fs.write') uploaded = Buffer.from((params.params as { content: string }).content, 'base64').toString('utf8')
    return {}
  })
  const rpc = { request: vi.fn(async () => ({ thread: { id: 't1', turns: [{ id: 'turn', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: '修一下登录', text_elements: [] }] },
    { type: 'agentMessage', id: 'r', text: '已定位到会话过期' },
  ] }] } })) }
  const ensureOpen = vi.fn(async () => true)
  useCodex.setState({ ensureOpen, sessions: { [sessionKey('local', 'codex')]: { opened: true, rpc, state: { threads: {} } } } as never })

  let draft: ReturnType<typeof useChatDraft> | undefined
  function Probe() {
    const key = useCodex(composerDraftKey)
    const { currentTargetId, currentThreadId, currentAgent, currentCwd } = useCodex()
    draft = useChatDraft({ draftKey: key, currentTargetId, currentThreadId, currentAgent, currentCwd, targets, sending: false })
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<Probe />))
    await act(async () => runHandoff({ id: 'id', request: { project: source, agent: 'codex', threadId: 't1', title: '修复登录' }, dest,
      withCode: true, signal: new AbortController().signal, onProgress: () => undefined }))

    expect(ensureOpen.mock.calls[0]).toEqual(['a', 'codex'])
    expect(useCodex.getState()).toMatchObject({ currentTargetId: 'a', currentCwd: '/state/worktrees/w', currentThreadId: null })
    expect(uploaded).toContain('修一下登录')
    expect(uploaded).toContain('已定位到会话过期')
    expect(draft!.draft).toContain('/state/worktrees/w')
    expect(draft!.draft).toContain('feature')
    expect(draft!.attach.attachments).toMatchObject([{ kind: 'file', name: '修复登录.md', status: 'ready' }])
    expect(draft!.attach.blockedReason).toBeNull()
    expect(rpc.request).not.toHaveBeenCalledWith('turn/start', expect.anything())
    expect(methods.some((item) => item.endsWith('codex.send'))).toBe(false)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
