// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OPENCODE_BASE, type TranslationSettings } from '@qn/protocol'
import { TranslationButton, TranslationDetail } from './Translation'

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(() => vi.unstubAllGlobals())

const settings: TranslationSettings = {
  configured: true, skipNext: false, baseUrl: OPENCODE_BASE, enabled: true, active: false, hasKey: true, override: false, model: 'm', language: 'English',
  canConfigure: true, pending: false, requests: 0, tokens: 0, replyChinese: false,
}

it.each([false, true])('shares thread translation controls, with credentials on desktop only (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.fn(async (method: string) => method === 'translation.toggle' ? { ...settings, active: true } : settings)
  const configure = vi.fn()
  const scope = { agent: 'pi', threadId: 'sample' } as const
  const click = async (label: string) => act(async () => {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.includes(label))
    expect(button).toBeDefined()
    button!.click()
  })
  try {
    await act(async () => root.render(<TranslationButton scope={scope} mobile={mobile} onConfigure={configure} request={request}
      subscribe={() => () => {}} dialog={body => <div>{body}</div>} />))
    await act(async () => host.querySelector('button')!.click())
    expect(host.textContent?.includes('配置节点翻译服务')).toBe(!mobile)
    await click('开启此对话的翻译')
    expect(request).toHaveBeenLastCalledWith('translation.toggle', { ...scope, enabled: true })
    expect(host.querySelector('button')?.getAttribute('aria-pressed')).toBe('true')
    if (!mobile) {
      await act(async () => host.querySelector('button')!.click())
      await click('配置节点翻译服务')
      expect(configure).toHaveBeenCalledOnce()
      expect(host.querySelector('input[type=password]')).toBeNull()
    }
  } finally { act(() => root.unmount()) }
})

it('expands and copies the stored translation without another request', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const copy = vi.fn(async () => true)
  try {
    act(() => root.render(<TranslationDetail value={{ text: 'real prompt', language: 'English', model: 'm' }} copy={copy} />))
    expect(host.textContent).not.toContain('real prompt')
    act(() => host.querySelector('button')!.click())
    expect(host.textContent).toContain('real prompt')
    await act(async () => host.querySelectorAll('button')[1]!.click())
    expect(copy).toHaveBeenCalledWith('real prompt')
    act(() => host.querySelector('button')!.click())
    expect(host.textContent).not.toContain('real prompt')
  } finally { act(() => root.unmount()) }
})

it.each([false, true])('hides the composer control and closes its dialog when the node is disabled (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  let reload!: () => void
  let enabled = false
  const request = async () => ({ ...settings, enabled, active: true, override: true })
  try {
    await act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId: 'sample' }} mobile={mobile}
      request={request} subscribe={load => { reload = load; return () => {} }} dialog={body => <div>{body}</div>} />))
    expect(host.childElementCount).toBe(0)
    enabled = true
    await act(async () => reload())
    await act(async () => host.querySelector('button')!.click())
    expect(host.querySelector('.qn-translation')).toBeTruthy()
    enabled = false
    await act(async () => reload())
    expect(host.childElementCount).toBe(0)
    enabled = true
    await act(async () => reload())
    expect(host.querySelector('.qn-translation')).toBeNull()
    expect(host.querySelector('button')).toBeTruthy()
  } finally { act(() => root.unmount()) }
})
