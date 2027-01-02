// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useChatDraft } from '../components/useChatDraft'
import { composerDraftKey, useCodex } from '../store/codex'
import { useMainDrafts } from '../store/draftMarks'
import { flushChatDrafts, loadChatDrafts, saveChatDrafts, type ChatDraft } from './chatDraftStorage'

vi.mock('./backend', async (original) => ({
  ...await original<typeof import('./backend')>(), call: vi.fn(async () => ({})), on: () => () => undefined,
}))

const KEY = 'qn-chat-drafts'
const chat = JSON.stringify(['ssh', '/repo', 'codex', 't1'])
const empty: ChatDraft = { text: '', annotations: [], attachments: [], skills: {} }
const image = { id: 'i', kind: 'image', name: 'shot.png', size: 3, dataUrl: 'data:image/png;base64,AAAA' } as const

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', {})
  localStorage.clear()
})
afterEach(() => {
  flushChatDrafts()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const save = (drafts: Record<string, ChatDraft>, agents = {}) => {
  saveChatDrafts(drafts, agents)
  flushChatDrafts()
}

it('restores text, quotes, skills and uploaded files, and reports attachments it could not keep', () => {
  save({ [chat]: {
    text: 'Look at [shot.png] and [big.zip] please',
    annotations: [{ id: 'annotation-1', quote: 'q', comment: 'c', screenshotId: 'i' }],
    attachments: [image,
      { id: 'u', kind: 'file', name: 'big.zip', size: 9, localPath: '/a', targetPath: null, status: 'uploading' },
      { id: 'f', kind: 'file', name: 'log.txt', size: 5, localPath: '/b', targetPath: '/home/u/log.txt', status: 'ready' }],
    skills: { codex: [{ name: 'review', path: '/s' }] },
  } })
  expect(localStorage.getItem(KEY)).not.toContain('base64')
  const { drafts, dropped } = loadChatDrafts()
  const draft = drafts[chat]!
  expect(dropped).toBe(2)
  expect(draft.text).not.toMatch(/shot\.png|big\.zip/)
  expect(draft.annotations).toEqual([{ id: expect.any(String), quote: 'q', comment: 'c' }])
  expect(draft.attachments).toEqual([{ id: expect.any(String), kind: 'file', name: 'log.txt', size: 5, localPath: '', targetPath: '/home/u/log.txt', status: 'ready' }])
  expect(draft.skills).toEqual({ codex: [{ name: 'review', path: '/s' }] })
})

it('removes sent drafts, expires old ones and ignores damaged data', () => {
  vi.useFakeTimers({ now: 1_000 })
  save({ [chat]: { ...empty, text: 'old' } })
  const { drafts } = loadChatDrafts()
  // Saving again without an edit must not extend its life.
  vi.setSystemTime(29 * 24 * 60 * 60_000)
  save(drafts)
  vi.setSystemTime(31 * 24 * 60 * 60_000)
  expect(loadChatDrafts().drafts).toEqual({})
  save({})
  expect(localStorage.getItem(KEY)).toBeNull()
  for (const bad of ['{', '[1]', `{"${'x'}":{"text":1}}`]) {
    localStorage.setItem(KEY, bad)
    expect(loadChatDrafts().drafts).toEqual({})
  }
})

it('gives up the longest draft when storage is full', () => {
  const write = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (value.length > 1000) throw new DOMException('full', 'QuotaExceededError')
    write.call(this, key, value)
  })
  save({ [chat]: { ...empty, text: 'x'.repeat(2000) }, other: { ...empty, text: 'short' } })
  expect(Object.keys(loadChatDrafts().drafts)).toEqual(['other'])
})

it('keeps nothing in the browser workbench', () => {
  vi.stubGlobal('qn', { web: { desktopName: 'pc' } })
  save({ [chat]: { ...empty, text: 'secret' } })
  expect(localStorage.length).toBe(0)
})

it('brings a new chat draft back after the window restarts', async () => {
  const state = { currentTargetId: 'ssh', currentCwd: '/repo', currentAgent: 'claude', currentThreadId: null } as const
  useCodex.setState(state)
  const key = composerDraftKey(state)
  let draft!: ReturnType<typeof useChatDraft>
  function Probe() {
    draft = useChatDraft({ draftKey: key, ...state, targets: [], sending: false, sendAndFollow: vi.fn() })
    return null
  }
  const open = async () => {
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(<Probe />))
    return root
  }
  const first = await open()
  await act(async () => draft.setDraft('half a thought'))
  window.dispatchEvent(new Event('pagehide'))
  const saved = localStorage.getItem(KEY)
  await act(async () => first.unmount())
  expect(saved).toContain('half a thought')

  useMainDrafts.setState({ newChatAgents: {} })
  const second = await open()
  expect(draft.draft).toBe('half a thought')
  expect(useMainDrafts.getState()).toMatchObject({ newChatAgents: { [key]: 'claude' } })
  expect(useMainDrafts.getState().keys.has(key)).toBe(true)
  await act(async () => draft.setDraft(''))
  await act(async () => second.unmount())
  expect(localStorage.getItem(KEY)).toBeNull()
})
