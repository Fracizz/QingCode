// @vitest-environment jsdom
import type { ItemView } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeBrowserPreview, useBrowserPreview } from '../store/browserPreview'
import { useCodex } from '../store/codex'
import { ChatServiceButton, LocalServiceButton } from './LocalServiceButton'

const source = { targetId: 'ssh', cwd: '/repo' }
const codex = useCodex.getState()
let host: HTMLElement
let root: Root
const show = (node: ReactNode) => act(() => root.render(node))
const button = () => host.querySelector('button')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { browserPreview: {} })
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/other' })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  closeBrowserPreview()
  useCodex.setState(codex, true)
  vi.unstubAllGlobals()
})

it('只有一个地址时点击直接打开，并沿用来源目标', async () => {
  await show(<LocalServiceButton urls={['http://0.0.0.0:5173/']} source={source} />)
  expect(button()?.textContent).toBe('localhost:5173')
  expect(button()?.getAttribute('aria-label')).toBe('在内置浏览器预览 http://localhost:5173/')
  await act(() => button()!.click())
  expect(useBrowserPreview.getState().request).toMatchObject({ initialUrl: 'http://localhost:5173/', targetId: 'ssh' })
})

it('多个地址时先选择再打开', async () => {
  await show(<LocalServiceButton urls={['http://localhost:3000/', 'http://localhost:5173/', 'http://127.0.0.1:7783/api']} source={source} />)
  expect(button()?.getAttribute('aria-label')).toBe('预览本机服务（3）')
  await act(() => button()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(rows.map((row) => row.textContent)).toEqual(['localhost:5173', 'localhost:3000', '127.0.0.1:7783/api'])
  expect(useBrowserPreview.getState().request).toBeNull()
  await act(() => rows[1]!.click())
  expect(useBrowserPreview.getState().request?.initialUrl).toBe('http://localhost:3000/')
})

it('没有地址或没有内置预览时不显示', async () => {
  await show(<LocalServiceButton urls={undefined} source={source} />)
  expect(button()).toBeNull()
  vi.stubGlobal('qn', {})
  await show(<LocalServiceButton urls={['http://localhost:1/']} source={source} />)
  expect(button()).toBeNull()
})

it('主聊从命令输出取得地址，服务命令失败后入口消失', async () => {
  const dev: ItemView = { kind: 'command', id: 'dev', command: 'pnpm dev', output: 'Local: http://localhost:5173/', status: 'inProgress' }
  await show(<ChatServiceButton items={[dev]} source={source} size="icon" />)
  expect(button()?.querySelector('.sr-only')?.textContent).toBe('localhost:5173')
  await show(<ChatServiceButton items={[{ ...dev, status: 'failed', exitCode: 1 }]} source={source} size="icon" />)
  expect(button()).toBeNull()
})
