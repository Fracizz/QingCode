// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { BrowserCredentialsApi } from '../../../../shared/browserPreview'
import { TooltipProvider } from '../../components/primitives'
import { BrowserCredentialSuggestions, BrowserCredentialsDialog } from './BrowserCredentialsDialog'

it('预览 CSV，按筛选结果导入多条账号，再确认批量删除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const origin = 'https://dev.test'
  const entries = [
    { id: 'one', origin, username: 'alice' },
    { id: 'two', origin, username: 'bob' },
    { id: 'other', origin: 'https://other.test', username: 'carol' },
  ]
  const api = {
    list: vi.fn<BrowserCredentialsApi['list']>().mockResolvedValue([]),
    save: vi.fn<BrowserCredentialsApi['save']>(),
    remove: vi.fn<BrowserCredentialsApi['remove']>().mockResolvedValue([]),
    previewCsv: vi.fn<BrowserCredentialsApi['previewCsv']>().mockResolvedValue({ id: 'preview', entries, ignored: 1 }),
    importCsv: vi.fn<BrowserCredentialsApi['importCsv']>().mockResolvedValue({ accounts: entries.slice(0, 2), added: 2, updated: 0, skipped: 0 }),
    discardCsv: vi.fn<BrowserCredentialsApi['discardCsv']>().mockResolvedValue(undefined),
    fill: vi.fn<BrowserCredentialsApi['fill']>(),
    answerOffer: vi.fn<BrowserCredentialsApi['answerOffer']>(),
  } satisfies BrowserCredentialsApi
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')]
    .find((element) => element.textContent === name)!
  const text = () => document.querySelector('[role="dialog"]')!.textContent
  const filter = (value: string) => act(() => {
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const selectAll = () => act(() => {
    const label = [...document.querySelectorAll('label')].find((element) => element.textContent === '全选筛选结果')!
    label.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
  })

  try {
    await act(() => root.render(<TooltipProvider>
      <BrowserCredentialsDialog api={api} target="ssh-test" trigger={createRef()} owner="current" currentOrigin={origin} onClose={vi.fn()} />
    </TooltipProvider>))
    await act(() => button('导入密码 CSV').click())
    expect(api.previewCsv).toHaveBeenCalledWith('ssh-test')
    expect(button('导入所选账号').disabled).toBe(true)
    expect(text()).toContain('1 条无效或重复记录')
    await act(() => button('取消').click())
    expect(api.discardCsv).toHaveBeenCalledWith('ssh-test', 'preview')
    await act(() => button('导入密码 CSV').click())
    await filter('dev.test')
    expect(text()).not.toContain('carol')
    await selectAll()
    expect(text()).toContain('已选择 2 个账号')
    await act(() => button('导入所选账号').click())
    expect(api.importCsv).toHaveBeenCalledWith('ssh-test', 'preview', ['one', 'two'], false)
    expect(text()).toContain('已添加 2 个')
    expect(document.querySelector('button[aria-label="填充账号 alice"]')).not.toBeNull()

    await selectAll()
    await act(() => button('删除所选账号').click())
    expect(text()).toContain('确定删除 2 个')
    expect(api.remove).not.toHaveBeenCalled()
    await act(() => button('确认删除').click())
    expect(api.remove).toHaveBeenCalledWith('ssh-test', ['one', 'two'])
    expect(text()).toContain('已删除 2 个')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('仅提示当前目标和站点的账号，点选后才请求填充', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const origin = 'http://localhost:7883'
  const api = {
    list: vi.fn().mockResolvedValue([
      { id: 'one', origin, username: 'alice' },
      { id: 'other', origin: 'http://localhost:7884', username: 'bob' },
    ]),
    fill: vi.fn().mockResolvedValue(true),
  }
  const close = vi.fn()
  try {
    await act(() => root.render(<TooltipProvider>
      <BrowserCredentialSuggestions api={api} target="ssh-test" origin={origin} owner="current" onClose={close} onError={vi.fn()} />
    </TooltipProvider>))
    expect(api.list).toHaveBeenCalledWith('ssh-test')
    expect(host.textContent).toContain('填充账号 alice')
    expect(host.textContent).not.toContain('bob')
    expect(api.fill).not.toHaveBeenCalled()
    await act(() => host.querySelector('button')!.click())
    expect(api.fill).toHaveBeenCalledExactlyOnceWith('current', 'one')
    expect(close).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
