// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  sessionStorage.clear()
  vi.resetModules()
})

it('restores unsent scopes from storage and notifies only when a draft appears or clears', async () => {
  sessionStorage.setItem('qn.terminal.draft:saved', JSON.stringify({ text: 'left over', files: [] }))
  sessionStorage.setItem('qn.terminal.draft:blank', JSON.stringify({ text: ' \n', files: [] }))
  const { hasTerminalDraft, saveTerminalDraft, subscribeTerminalDrafts } = await import('./terminalDraftStorage')
  const has = (scope: string) => hasTerminalDraft((item) => item === scope)
  const listener = vi.fn()
  const unsubscribe = subscribeTerminalDrafts(listener)

  expect(has('saved')).toBe(true)
  expect(has('blank')).toBe(false)
  saveTerminalDraft('new', { text: 'a', files: [] })
  saveTerminalDraft('new', { text: 'ab', files: [] })
  expect(has('new')).toBe(true)
  expect(listener).toHaveBeenCalledTimes(1)
  saveTerminalDraft('new', { text: '', files: [], annotations: [{ quote: 'q', comment: '' }] })
  expect(has('new')).toBe(true)
  saveTerminalDraft('new', { text: '', files: [] })
  expect(has('new')).toBe(false)
  expect(listener).toHaveBeenCalledTimes(2)
  unsubscribe()
  saveTerminalDraft('saved', { text: '', files: [] })
  expect(listener).toHaveBeenCalledTimes(2)
})
