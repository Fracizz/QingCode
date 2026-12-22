// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as clipboard from '../lib/clipboard'
import { ErrorNote } from './FeedbackRow'

it('错误提示显示说明，复制按钮给出原始错误', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const raw = "lastTurnId 'turn' identifies an in-progress turn"
  try {
    await act(() => root.render(<ErrorNote message={raw} copyable />))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('暂时不能从这里创建分支')
    expect(host.textContent).not.toContain('lastTurnId')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="复制原始错误"]')!.click())
    expect(copy).toHaveBeenCalledWith(raw, expect.any(HTMLElement))
    expect(host.querySelector('[aria-label="已复制"]')).not.toBeNull()
    await act(() => root.render(<ErrorNote message={raw} />))
    expect(host.querySelector('[aria-label="复制原始错误"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})
