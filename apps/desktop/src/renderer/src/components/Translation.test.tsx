// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AUTO_TRANSLATION_LANGUAGE, OPENCODE_BASE, type TranslationSettings } from '@qn/protocol'
import { addEnglishMessages, setLocale } from '@qn/codex-client'
import sharedEnglish from '../../../../../../packages/codex-client/src/i18n/shared.en'
import { TranslationAction, TranslationButton, translationLanguageLabel } from './Translation'

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(() => vi.unstubAllGlobals())

const settings: TranslationSettings = {
  configured: true, skipNext: false, baseUrl: OPENCODE_BASE, enabled: true, active: false, hasKey: true, override: false, model: 'm', language: 'English',
  canConfigure: true, pending: false, requests: 0, tokens: 0, translateReplies: false,
}

it.each([false, true])('shares thread translation controls, with credentials on desktop only (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.fn(async (method: string) => ({ ...settings, active: method !== 'translation.read' }))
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
    const trigger = host.querySelector('button')!
    expect(trigger.querySelector('.lucide-languages')).toBeTruthy()
    expect(trigger.querySelector('.bg-qn-warn')).toBeNull()
    await act(async () => host.querySelector('button')!.click())
    expect(host.textContent?.includes('配置节点翻译服务')).toBe(!mobile)
    request.mockResolvedValueOnce({ ...settings, active: true, pending: true })
    await click('开启此对话的翻译')
    expect(trigger.getAttribute('aria-label')).toBe('正在翻译…')
    expect(trigger.querySelector('.animate-spin')).toBeNull()
    expect(trigger.querySelector('.lucide-languages')).toBeTruthy()
    await act(async () => trigger.click())
    await click('取消翻译')
    expect(request).toHaveBeenCalledWith('translation.toggle', { ...scope, enabled: true })
    expect(request).toHaveBeenLastCalledWith('translation.cancel', scope)
    expect(host.querySelector('button')?.getAttribute('aria-pressed')).toBe('true')
    await act(async () => trigger.click())
    request.mockResolvedValueOnce({ ...settings, active: true, skipNext: true })
    await click('此对话下一条发原文（所有设备）')
    expect(request).toHaveBeenLastCalledWith('translation.skip', { ...scope, skip: true })
    expect(trigger.getAttribute('aria-label')).toBe('下一条发原文')
    expect(trigger.getAttribute('data-qn-tip')).toBe(mobile ? null : '下一条发原文')
    expect(trigger.querySelector('.lucide-languages')).toBeTruthy()
    expect(trigger.querySelector('.bg-qn-warn')).toBeTruthy()
    await act(async () => trigger.click())
    await click('取消下一条发原文')
    expect(request).toHaveBeenLastCalledWith('translation.skip', { ...scope, skip: false })
    expect(trigger.querySelector('.bg-qn-warn')).toBeNull()
    if (!mobile) {
      await act(async () => host.querySelector('button')!.click())
      await click('配置节点翻译服务')
      expect(configure).toHaveBeenCalledOnce()
      expect(host.querySelector('input[type=password]')).toBeNull()
    }
  } finally { act(() => root.unmount()) }
})

it('opens and copies the stored translation without another request', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const copy = vi.fn(async () => true)
  try {
    act(() => root.render(<TranslationAction value={{ text: 'real prompt', language: 'English', model: 'm' }} copy={copy} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="查看译文"]')!
    const dialog = () => document.querySelector('[role="dialog"][aria-label="译文 · 英语"]')
    expect(trigger.textContent).toBe('')
    expect(dialog()).toBeNull()
    await act(async () => trigger.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(dialog()?.querySelector('p')?.textContent).toBe('real prompt')
    const copyButton = dialog()?.querySelector<HTMLButtonElement>('button[aria-label="复制译文"]')!
    await act(async () => copyButton.click())
    expect(copy).toHaveBeenCalledWith('real prompt', copyButton)
    expect(copyButton.getAttribute('aria-label')).toBe('已复制')
    await act(async () => trigger.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(dialog()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it.each([
  ['zh', '自动检测 · 中英互译', '发送时自动中英互译'],
  ['en', 'Auto-detect · Chinese ↔ English', 'Automatically translate between Chinese and English on send'],
] as const)('localizes the automatic mode label and composer action in %s', async (locale, language, action) => {
  addEnglishMessages(sharedEnglish)
  setLocale(locale)
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = async () => ({ ...settings, active: true, language: AUTO_TRANSLATION_LANGUAGE })
  try {
    expect(translationLanguageLabel(AUTO_TRANSLATION_LANGUAGE)).toBe(language)
    await act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId: 'sample' }}
      request={request} subscribe={() => () => {}} dialog={body => <div>{body}</div>} />))
    const trigger = host.querySelector('button')!
    expect(trigger.getAttribute('aria-label')).toBe(action)
    await act(async () => trigger.click())
    expect(host.textContent).toContain(language)
    expect(host.textContent).not.toContain(AUTO_TRANSLATION_LANGUAGE)
  } finally {
    await act(async () => root.unmount())
    setLocale('zh')
  }
})

it.each([false, true])('hides the composer control and closes its dialog when the node is disabled (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  let reload!: () => void
  let enabled = false
  let enabledAgents = ['codex', 'pi']
  const request = async () => ({ ...settings, enabled, enabledAgents, active: true, override: true })
  try {
    await act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId: 'sample' }} mobile={mobile}
      request={request} subscribe={load => { reload = load; return () => {} }} dialog={body => <div>{body}</div>} />))
    expect(host.childElementCount).toBe(0)
    enabled = true
    await act(async () => reload())
    await act(async () => host.querySelector('button')!.click())
    expect(host.querySelector('.qn-translation')).toBeTruthy()
    enabledAgents = ['pi']
    await act(async () => reload())
    expect(host.childElementCount).toBe(0)
    enabledAgents = ['codex']
    await act(async () => reload())
    expect(host.querySelector('.qn-translation')).toBeNull()
    await act(async () => host.querySelector('button')!.click())
    enabled = false
    await act(async () => reload())
    expect(host.childElementCount).toBe(0)
    enabled = true
    await act(async () => reload())
    expect(host.querySelector('.qn-translation')).toBeNull()
    expect(host.querySelector('button')).toBeTruthy()
  } finally { act(() => root.unmount()) }
})
