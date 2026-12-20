// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { RunPanel } from './RunPanel'
import { appendOutput, emptyOutput } from './outputModel'
import { useRunStore } from './runStore'
import type { RunInfo } from './types'

it('运行输出中的 HTTP(S) 地址可单击打开，保留跨片段样式与原文', async () => {
  const openExternalLink = vi.fn(async () => true)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { openExternalLink, browserPreview: {}, requestPort: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const cwd = '/workspace'
  const chat = useCodex.getState()
  useCodex.setState({ currentTargetId: 'linux', currentCwd: cwd })
  const run: RunInfo = {
    runId: 'vite', label: 'dev · 前端', cwd, workdir: cwd, command: 'pnpm dev', pid: 42, startedAt: 0, lastSeq: 2,
  }
  const urls = ['http://localhost:7883/', 'http://192.168.10.93:7883/', 'https://[::1]:7883/a(b)?q=x#start']
  const output = appendOutput(emptyOutput(),
    `  ➜  Local:   \u001b[36m${urls[0]}\u001b[0m\n  ➜  Network: \u001b[36mhttp://192.168.`, 'stdout', 1)
  useRunStore.setState({
    init: vi.fn(async () => {}),
    loadConfigs: vi.fn(async () => {}),
    targets: { linux: { platform: 'linux', runs: { vite: run }, loading: false, loaded: true, error: null } },
    outputs: { vite: appendOutput(output, `\u001b[1m10.93:7883/\u001b[0m\nsrc/a.ts:12:5 error\nsee (${urls[2]}), file:///tmp/log and http://`, 'stdout', 2) },
  })

  try {
    await act(() => root.render(<TooltipProvider><RunPanel targetId="linux" cwd={cwd} /></TooltipProvider>))
    const links = [...host.querySelectorAll<HTMLAnchorElement>('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(urls)
    expect(links.map((link) => link.textContent)).toEqual(urls)
    expect(links[1]?.querySelectorAll('span')).toHaveLength(2)
    expect(links[1]?.querySelectorAll('span')[1]?.style.fontWeight).toBe('600')
    expect(links[2]?.parentElement?.textContent).toBe(`see (${urls[2]}), file:///tmp/log and http://`)
    // 文件位置只在对话的命令输出里可点。
    expect([...host.querySelectorAll('button')].some((button) => button.textContent?.includes('a.ts'))).toBe(false)
    expect(openExternalLink).not.toHaveBeenCalled()
    for (const [index, link] of links.entries()) {
      await act(() => link.click())
      expect(useBrowserPreview.getState().request).toMatchObject({
        targetId: 'linux', initialUrl: urls[index],
      })
    }
    const preview = [...host.querySelectorAll('button')]
      .find((button) => button.getAttribute('aria-label') === `在内置浏览器中打开 ${urls[0]}`)
    expect(preview).toBeDefined()
    await act(() => preview?.click())
    expect(useBrowserPreview.getState().request).toMatchObject({ scope: JSON.stringify(['linux', cwd]), initialUrl: urls[0] })
    expect(openExternalLink).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    useRunStore.setState(useRunStore.getInitialState(), true)
    closeBrowserPreview()
    useCodex.setState(chat, true)
    host.remove()
    vi.unstubAllGlobals()
  }
})
