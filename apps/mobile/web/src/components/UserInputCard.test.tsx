// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { parseAsyncQuestions, type ApprovalView } from '@qn/codex-client'
import { UserInputCard as DesktopCard } from '../../../../desktop/src/renderer/src/components/UserInputCard'
import { UserInputCard } from './UserInputCard'

const question = (id: string) => ({
  id, header: `题头${id}`, question: `问题${id}`, multiSelect: false, isOther: false,
  isSecret: false, options: [{ label: `选项${id}`, description: '说明' }],
})

it('手机可独立展开选项预览，预览上没有外链', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const { options, ...base } = question('preview')
  const approval = { title: '提问', questions: [{ ...base, options: [{ ...options[0]!, preview: '**示例** [文档](https://example.com)' }] }] }
  try {
    await act(() => root.render(<UserInputCard approval={approval} submitting={false} offline={false} onSubmit={vi.fn()} />))
    const details = host.querySelector('details')!
    expect(details.querySelector('strong')?.textContent).toBe('示例')
    expect(details.querySelector('a')).toBeNull()
    await act(() => details.querySelector('summary')!.click())
    expect(host.querySelector('[role="radio"]')?.getAttribute('aria-checked')).toBe('false')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it.each([
  ['行内编号', '实施范围： ① 接口； ② 页面。是否授权？'],
  ['原有换行', '实施范围：\n  ① 接口； ② 页面。\n\n是否授权？'],
])('保留提问正文中的%s与选项回传值', async (_name, prompt) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onSubmit = vi.fn()
  const approval = { title: '提问', questions: [{ ...question('a'), question: prompt, isOther: true }] }
  try {
    await act(() => root.render(<UserInputCard approval={approval} submitting={false} offline={false} onSubmit={onSubmit} />))
    const legend = host.querySelector('legend')
    expect(legend?.textContent).toBe('题头a' + prompt)
    expect(legend?.classList.contains('whitespace-pre-wrap')).toBe(true)
    expect(host.querySelector('input')?.getAttribute('aria-label')).toBe(prompt)
    await act(() => host.querySelector<HTMLButtonElement>('[role="radio"]')!.click())
    const submit = [...host.querySelectorAll('button')].find((button) => button.textContent === '提交回答')!
    await act(() => submit.click())
    expect(onSubmit).toHaveBeenCalledWith({ a: ['选项a'] })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it.each([true, false])('多个问题分页作答，下一题和提交始终在右侧（可跳过 %s）', async (allowSkip) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onSubmit = vi.fn()
  const approval = { requestId: 1, title: '提问', questions: [question('a'), question('b')] } as unknown as ApprovalView
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === text)!
  const footer = () => [...host.querySelectorAll('[aria-busy] button')].map((item) => item.textContent)
  const skip = allowSkip ? ['跳过'] : []
  const click = (text: string) => act(() => { button(text).click() })
  try {
    await act(() => root.render(<UserInputCard approval={approval} submitting={false} offline={false} onSubmit={onSubmit} allowSkip={allowSkip} />))
    expect(host.querySelectorAll('fieldset')).toHaveLength(1)
    expect(host.querySelector('[aria-busy]')?.classList.contains('grid-cols-2')).toBe(true)
    expect(footer()).toEqual([...skip, '下一题'])
    expect(button('下一题').classList.contains('col-start-2')).toBe(true)
    await click('选项a说明')
    await click('下一题')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(footer()).toEqual([...skip, '提交回答'])
    expect(button('提交回答').classList.contains('col-start-2')).toBe(true)
    await click('选项b说明')
    await click('提交回答')
    expect(onSubmit).toHaveBeenCalledWith({ a: ['选项a'], b: ['选项b'] })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('同步期间可填写自由回答，接回后保留原答案并允许提交', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onSubmit = vi.fn()
  const approval = { title: 'Agent 需要你的回答', questions: [{ ...question('repo'), isOther: true, options: [] }] }
  const render = (offline: boolean) => act(() =>
    root.render(<UserInputCard approval={approval} submitting={false} offline={offline} onSubmit={onSubmit} allowSkip={false} />))
  try {
    await render(true)
    const input = host.querySelector('input')!
    const submit = host.querySelector('button')!
    expect(input.matches(':disabled')).toBe(false)
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'org/repo')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(submit.disabled).toBe(true)
    await render(false)
    expect(input.value).toBe('org/repo')
    expect(submit.disabled).toBe(false)
    await act(() => submit.click())
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ repo: ['org/repo'] })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it.each([['手机', UserInputCard], ['电脑', DesktopCard]])('%s在推荐项后显示标记，提交选项原文', async (_name, Card) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onSubmit = vi.fn()
  const questions = parseAsyncQuestions('m', [{ title: '我推荐「业务管家」。统一用哪个？', options: ['业务管家', '业务运维'] }])
  try {
    await act(() => root.render(<Card approval={{ title: '提问', questions }} onSubmit={onSubmit} />))
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(options.map((option) => option.textContent)).toEqual(['业务管家（推荐）', '业务运维'])
    await act(() => options[0]!.click())
    expect(options[0]!.getAttribute('aria-checked')).toBe('true')
    await act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === '提交回答')!.click())
    expect(onSubmit).toHaveBeenCalledWith({ [questions[0]!.id]: ['业务管家'] })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
