// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ApprovalView } from '@qn/codex-client'
import { UserInputCard } from './UserInputCard'

const question = (id: string) => ({
  id, header: `题头${id}`, question: `问题${id}`, multiSelect: false, isOther: false,
  isSecret: false, options: [{ label: `选项${id}`, description: '说明' }],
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

it('多个问题分页作答，跳过在左、下一题或提交在右', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onSubmit = vi.fn()
  const approval = { requestId: 1, title: '提问', questions: [question('a'), question('b')] } as unknown as ApprovalView
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === text)!
  const footer = () => [...host.querySelectorAll('[aria-busy] button')].map((item) => item.textContent)
  const click = (text: string) => act(() => { button(text).click() })
  try {
    await act(() => root.render(<UserInputCard approval={approval} submitting={false} offline={false} onSubmit={onSubmit} />))
    expect(host.querySelectorAll('fieldset')).toHaveLength(1)
    expect(footer()).toEqual(['跳过', '下一题'])
    await click('选项a说明')
    await click('下一题')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(footer()).toEqual(['跳过', '提交回答'])
    await click('选项b说明')
    await click('提交回答')
    expect(onSubmit).toHaveBeenCalledWith({ a: ['选项a'], b: ['选项b'] })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
