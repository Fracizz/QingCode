// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CollaborationState } from '@qn/protocol'
import { BackendCallError } from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { CollaborationDialog } from './CollaborationDialog'
import { useCollaboration } from './useCollaboration'

const backend = vi.hoisted(() => ({ call: vi.fn(), listeners: new Set<(event: object) => void>() }))
vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(),
  call: backend.call,
  on: (name: string, listener: (event: object) => void) => {
    if (name === 'server.evt') backend.listeners.add(listener)
    return () => backend.listeners.delete(listener)
  },
}))

const chat = { targetId: 'ssh', agent: 'claude', threadId: 'main' } as const
let state: CollaborationState
let close: () => Promise<void>
const openThread = vi.fn()

function Probe() {
  const current = useCollaboration(chat)
  return current ? <CollaborationDialog chat={chat} cwd="/repo" state={current} onClose={() => {}} /> : <p>none</p>
}
async function open() {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  close = async () => {
    await act(() => root.unmount())
    host.remove()
  }
  await act(async () => root.render(<Probe />))
}
const click = (selector: string, text = '') => act(async () =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((item) => item.textContent!.includes(text))!.click())

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  useTargets.setState({ states: { ssh: { id: 'ssh', state: 'ready' } } })
  useCodex.setState({ openThread })
  state = { enabled: false, children: [] }
  backend.call.mockImplementation(async (_name: string, { method, params }: { method: string; params: { enabled: boolean } }) => {
    if (method === 'collaboration.set') {
      state = { ...state, enabled: params.enabled }
      for (const listener of backend.listeners) listener({ targetId: 'ssh', name: 'collaboration.changed', payload: {} })
    }
    return state
  })
})
afterEach(async () => {
  await close()
  backend.call.mockReset()
  openThread.mockReset()
  vi.unstubAllGlobals()
})

it('asks the target to allow this chat, then lists and opens the chats it started', async () => {
  await open()
  const toggle = () => document.querySelector('[role="switch"]')!
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await click('[role="switch"]')
  expect(backend.call).toHaveBeenCalledWith('server.req', { targetId: 'ssh', method: 'collaboration.set',
    params: { agent: 'claude', threadId: 'main', cwd: '/repo', enabled: true } })
  expect(toggle().getAttribute('aria-checked')).toBe('true')

  state = { ...state, children: [{ id: 'a', agent: 'codex', threadId: 'child', title: 'Review the diff', status: 'waiting', at: 1 }] }
  await act(async () => { for (const listener of backend.listeners) listener({ targetId: 'ssh', name: 'collaboration.changed' }) })
  expect(document.body.textContent).toContain('等待你处理')
  expect(document.body.textContent).toContain('Review the diff')
  await click('li button', '打开对话')
  expect(openThread).toHaveBeenCalledWith('child', 'codex')
})

it('links a started chat to its origin instead of offering the switch', async () => {
  state = { enabled: false, children: [], parent: { agent: 'codex', threadId: 'origin' } }
  await open()
  expect(document.querySelector('[role="switch"]')).toBeNull()
  await click('button', '打开原对话')
  expect(openThread).toHaveBeenCalledWith('origin', 'codex')
})

it('shows why the target refused, and nothing for an older target service', async () => {
  backend.call.mockImplementation(async (_name: string, { method }: { method: string }) => {
    if (method === 'collaboration.set') throw new BackendCallError('forbidden', '仅受信任项目中的对话可以发起其他对话')
    return state
  })
  await open()
  await click('[role="switch"]')
  expect(document.body.textContent).toContain('仅受信任项目中的对话')
  await close()
  backend.call.mockRejectedValue(new BackendCallError('method', 'unknown'))
  await open()
  expect(document.body.textContent).toBe('none')
})
