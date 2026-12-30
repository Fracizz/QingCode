// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { GitWorkspaceIcon, useGitWorkspace } from './GitWorkspace'

it('reads only visible checkouts and discards a late result after switching targets', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const visible: Array<(value: boolean) => void> = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      visible.push((isIntersecting) => callback([{ isIntersecting }]))
    }
    observe() {}
    disconnect() {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const checkout = { root: '/repo', linked: false, branch: 'main' }
  let finish!: (info: typeof checkout) => void
  const read = vi.fn<() => Promise<typeof checkout | null>>()
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce(checkout)
    .mockRejectedValueOnce(new Error('Unknown method'))
  function Row({ target }: { target: string }) {
    const git = useGitWorkspace(target, '/repo', read)
    return <button ref={git.ref}>{git.info && <GitWorkspaceIcon info={git.info} />}</button>
  }
  try {
    await act(() => root.render(<Row target="first" />))
    expect(read).not.toHaveBeenCalled()
    await act(() => visible[0]!(true))
    await act(() => root.render(<Row target="second" />))
    await act(() => visible[1]!(true))
    await act(() => finish({ ...checkout, linked: true }))
    expect(host.querySelector('[aria-label="Git 仓库"]')).toBeTruthy()
    await act(() => visible[1]!(false))
    await act(() => visible[1]!(true))
    expect(read).toHaveBeenCalledTimes(3)
    expect(host.querySelector('svg')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
