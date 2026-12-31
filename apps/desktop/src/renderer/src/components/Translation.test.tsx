// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AUTO_TRANSLATION_LANGUAGE, OPENCODE_BASE, type TranslationSettings } from '@qn/protocol'
import { addEnglishMessages, setLocale, type ThreadView } from '@qn/codex-client'
import sharedEnglish from '../../../../../../packages/codex-client/src/i18n/shared.en'
import { ReplyTranslation } from './ReplyTranslation'
import { ReplyTranslationScope } from './ReplyTranslationScope'
import { TranslationButton, translationLanguageLabel } from './Translation'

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

it.each([false, true])('offers the original for the first message of a new chat only (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.fn(async () => ({ ...settings, active: true, override: null }))
  const configure = vi.fn()
  const onSkip = vi.fn()
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)
  const render = (skip: boolean, threadId?: string) => act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId }} mobile={mobile}
    onConfigure={mobile ? undefined : configure} draft={{ skip, onSkip }} request={request} subscribe={() => () => {}} dialog={body => <div>{body}</div>} />))
  try {
    await render(false)
    await act(async () => host.querySelector('button')!.click())
    expect(configure).not.toHaveBeenCalled()
    await act(async () => button('首条消息发原文')!.click())
    expect(onSkip).toHaveBeenLastCalledWith(true)
    expect(request).toHaveBeenCalledOnce()
    await render(true)
    const trigger = host.querySelector('button')!
    expect(trigger.getAttribute('aria-label')).toBe('首条消息发原文')
    expect(trigger.querySelector('.bg-qn-warn')).toBeTruthy()
    await act(async () => trigger.click())
    await act(async () => button('取消首条消息发原文')!.click())
    expect(onSkip).toHaveBeenLastCalledWith(false)
    await render(true, 'thread')
    expect(trigger.querySelector('.bg-qn-warn')).toBeNull()
  } finally { act(() => root.unmount()) }
})

it.each([undefined, 'sample'])('keeps the phone entry so a disabled node can be turned back on (thread = %s)', async threadId => {
  const host = document.createElement('div')
  const root = createRoot(host)
  let enabled = false
  const request = vi.fn(async (method: string, _params: unknown) => {
    if (method === 'translation.toggle') enabled = true
    return { ...settings, enabled, active: enabled, override: null }
  })
  try {
    await act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId }} mobile
      request={request} subscribe={() => () => {}} dialog={body => <div>{body}</div>} />))
    const trigger = host.querySelector('button')!
    expect(trigger.getAttribute('aria-pressed')).toBe('false')
    await act(async () => trigger.click())
    const actions = Array.from(host.querySelectorAll<HTMLButtonElement>('.qn-translation button'))
    expect(actions.map(item => item.textContent)).toEqual(['开启节点默认翻译'])
    await act(async () => actions[0]!.click())
    const [, params] = request.mock.calls.find(([method]) => method === 'translation.toggle')!
    expect(params).toEqual(threadId ? { agent: 'codex', enabled: true } : expect.objectContaining({ agent: 'codex', enabled: true }))
    expect(trigger.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.qn-translation')).toBeNull()
  } finally { act(() => root.unmount()) }
})

it.each([false, true])('hides the composer control and closes its dialog when it no longer applies (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  let reload!: () => void
  // The phone keeps its entry when the node is off, so only the agent selection hides it there.
  let enabled = mobile
  let enabledAgents = ['codex', 'pi']
  const request = async () => ({ ...settings, enabled, enabledAgents, active: true, override: true })
  try {
    if (mobile) enabledAgents = ['pi']
    await act(async () => root.render(<TranslationButton scope={{ agent: 'codex', threadId: 'sample' }} mobile={mobile} onConfigure={mobile ? undefined : () => {}}
      request={request} subscribe={load => { reload = load; return () => {} }} dialog={body => <div>{body}</div>} />))
    expect(host.childElementCount).toBe(0)
    enabled = true
    enabledAgents = ['codex', 'pi']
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
    if (mobile) enabledAgents = ['pi']
    else enabled = false
    await act(async () => reload())
    expect(host.childElementCount).toBe(0)
    enabled = true
    enabledAgents = ['codex']
    await act(async () => reload())
    expect(host.querySelector('.qn-translation')).toBeNull()
    expect(host.querySelector('button')).toBeTruthy()
  } finally { act(() => root.unmount()) }
})

it.each([false, true])('requests only the selected final reply in manual mode (mobile = %s)', async mobile => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const scope = { agent: 'pi', threadId: 'sample' } as const
  const items = ['progress', 'first', 'second', 'stopped', 'live'].map(id =>
    ({ kind: 'agent' as const, id, streaming: id === 'live', text: id + ' reply' }))
  const view: ThreadView = {
    id: scope.threadId, items, activeTurnId: 't4', status: 'running', activity: 'pending', pendingApprovals: [],
    turns: [['progress', 'first'], ['second'], ['stopped'], ['live']].map((itemIds, i) => ({
      id: 't' + (i + 1), startedAtMs: null, durationMs: null, itemIds,
      outcome: i === 2 ? 'interrupted' : i === 3 ? undefined : 'completed',
    })),
  }
  let reload!: () => void
  let active = true
  const request = vi.fn(async (method: string, _params: unknown) => method === 'translation.read'
    ? { ...settings, active, translateReplies: true, replyMode: 'manual' } : { accepted: true })
  const buttons = () => host.querySelectorAll<HTMLButtonElement>('button[aria-label="翻译这条回复"]')
  try {
    await act(() => root.render(<ReplyTranslationScope view={view}>
      {items.map(item => <ReplyTranslation key={item.id} item={item} mobile={mobile}>
        {(text, action) => <div>{text}{action}</div>}
      </ReplyTranslation>)}
      <TranslationButton scope={scope} mobile={mobile} request={request}
        subscribe={load => { reload = load; return () => {} }} dialog={body => body} />
    </ReplyTranslationScope>))
    expect(buttons()).toHaveLength(2)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('translation.read', scope)
    request.mockRejectedValueOnce(new Error('offline'))
    await act(() => buttons()[1]!.click())
    expect(request).toHaveBeenLastCalledWith('translation.reply', { ...scope, turnId: 't2', itemId: 'second', text: 'second reply' })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="重试翻译"]')!.click())
    expect(request).toHaveBeenCalledTimes(3)
    active = false
    await act(async () => reload())
    expect(buttons()).toHaveLength(0)
  } finally { act(() => root.unmount()) }
})
