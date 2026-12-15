// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useTerminalHistoryFill } from './useTerminalHistoryFill'

let root: ReturnType<typeof createRoot>
const node = { clientHeight: 400, scrollHeight: 400, scrollTop: 0 }
let filling: boolean

function Probe({ cursor, enabled = true, load }: { cursor?: string; enabled?: boolean; load: () => Promise<void> }) {
  filling = useTerminalHistoryFill({ scrollRef: { current: node as HTMLElement }, enabled, cursor, entries: [], load })
  return null
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.assign(node, { clientHeight: 400, scrollHeight: 400, scrollTop: 0 })
  root = createRoot(document.createElement('div'))
})
afterEach(async () => {
  await act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('整轮工具折叠成一行时连续补读，到上限后交还手动翻页', async () => {
  let page = 0
  const load = vi.fn(async () => { page++; render() })
  const render = () => root.render(<Probe cursor={'page-' + page} load={load} />)
  await act(async () => render())
  expect(load).toHaveBeenCalledTimes(5)
  expect(filling).toBe(false)
})

it('正在上翻、内容已够或未连接时不补读', async () => {
  const load = vi.fn(async () => {})
  await act(async () => root.render(<Probe cursor="a" enabled={false} load={load} />))
  expect(filling).toBe(false)
  node.scrollHeight = 900
  node.scrollTop = 500
  await act(async () => root.render(<Probe cursor="a" load={load} />))
  Object.assign(node, { scrollHeight: 590, scrollTop: 0 })
  await act(async () => root.render(<Probe cursor="b" load={load} />))
  expect(filling).toBe(false)
  expect(load).not.toHaveBeenCalled()
})
