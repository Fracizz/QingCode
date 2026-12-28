// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { setGateway } from '../client'
import { useApp } from '../store'
import { clearToasts } from '../toast'
import { useWorkspace } from '../workspace'
import { AndroidShareTarget } from './AndroidShareTarget'

it.each(['会话 · Codex', '新建对话'])('分享至「%s」时先确认，追加后清理失败仅重试清理，下一份分享仍需确认', async (entry) => {
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const project = { id: 'project', targetId: 'local', name: '项目', path: '/work', lastOpenedAt: 0 }
  const shares = [1, 2].map((n) => ({
    id: `00000000-0000-0000-0000-00000000000${n}`, expiresAt: Date.now() + 600_000, hasText: true, imageCount: 1,
    text: `分享${n}`, images: [{ name: 'a.png', dataUrl: 'data:image/png;base64,AQ==', mime: 'image/png' }],
  }))
  const reads: string[] = []
  const removals: string[] = []
  const dialog = HTMLDialogElement.prototype
  const missing = (['showModal', 'close'] as const).filter((name) => !dialog[name])
  for (const name of missing) Object.defineProperty(dialog, name, { configurable: true, value: vi.fn() })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('QnNative', {
    shareVersion: () => 1,
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      let result: unknown
      if (method === 'share.list') result = shares
      if (method === 'share.read') {
        reads.push(params.id)
        result = shares.find((share) => share.id === params.id)
      }
      if (method === 'share.remove') {
        removals.push(params.id)
        result = removals.length > 2 && shares[0]?.id === params.id
        if (result) shares.shift()
      }
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  const send = vi.fn(async () => true)
  const setDraftText = vi.fn<typeof app.setDraftText>((draftText, images) => {
    useApp.setState({ draftText, draftImages: [...(images ?? [])] })
  })
  useApp.setState({
    page: 'workspace', booting: false, activeId: 'pc', eventsConnected: true, draftText: '原稿', setDraftText, send,
    connections: [{ id: 'pc', name: '电脑', host: 'pc', port: 38500, desktopName: '电脑', fp: 'pc', createdAt: 1 }],
    loadAgentSettings: async () => {
      useApp.setState({ agentSettings: { defaultAgent: 'codex', agents: { local: { codex: { enabled: false } } } } })
    },
    openLocalDraft: async (selectedAgent) => {
      useApp.setState({ page: 'chat', selectedAgent, selectedThreadId: null, selectedLocalDraftId: 'new' })
      return true
    },
    selectProject: async () => { useApp.setState({ selectedTargetId: 'local', selectedProjectId: project.id }) },
    openThread: async (selectedThreadId) => {
      useApp.setState({ page: 'chat', selectedAgent: 'codex', selectedThreadId })
      return true
    },
    loadModels: async () => {},
  })
  useWorkspace.setState({
    projects: { pc: { items: [project], loaded: true, error: false, loading: false } },
    threads: { pc: [{ id: 'thread', agent: 'codex', targetId: 'local', projectId: project.id,
      title: '会话', preview: '', cwd: project.path, updatedAt: 1 }] },
    loadProjects: async () => {},
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === label)
    if (!button) throw new Error(`找不到按钮 ${label}`)
    await act(async () => { button.click() })
  }
  const select = async () => {
    await click('电脑')
    await click('项目')
    await click(entry)
    if (entry === '新建对话') expect(host.textContent).toContain('项目 · Pi')
  }
  try {
    const [first, second] = shares.map((item) => item.id)
    await act(async () => root.render(<AndroidShareTarget />))
    await select()
    expect(reads).toEqual([])
    await click('加入草稿')
    expect(useApp.getState().draftText).toBe('原稿\n\n分享1 [a.png]')
    await click('稍后处理')
    await click('清理暂存')
    await click('重试清理')
    await act(async () => root.render(null))
    await act(async () => root.render(<AndroidShareTarget />))
    expect(host.textContent).not.toContain('选择电脑')
    await click('重试清理')
    expect(removals).toEqual([first, first, first])
    expect(reads).toEqual([first])
    expect(setDraftText).toHaveBeenCalledTimes(1)
    expect(useApp.getState().draftImages).toHaveLength(1)
    await select()
    expect(setDraftText).toHaveBeenCalledTimes(1)
    await click('加入草稿')
    expect(reads).toEqual([first, second])
    expect(useApp.getState().draftText).toBe('原稿\n\n分享1 [a.png]\n\n分享2 [a-2.png]')
    expect(useApp.getState().draftImages).toHaveLength(2)
    expect(send).not.toHaveBeenCalled()
    expect(shares).toHaveLength(0)
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    useApp.setState(app, true)
    useWorkspace.setState(workspace, true)
    setGateway(null)
    for (const name of missing) Reflect.deleteProperty(dialog, name)
    vi.unstubAllGlobals()
  }
})
