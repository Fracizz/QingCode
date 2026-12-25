// @vitest-environment jsdom
import type { TimedItem, WorkTime } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkGroup } from './MessageItem'
import { StepDuration } from './MessageToolDetails'
import { TooltipProvider } from './primitives'

let host: HTMLDivElement
let root: Root
const render = (node: ReactNode) => act(() => root.render(<TooltipProvider>{node}</TooltipProvider>))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('命令、其他工具和子代理显示用时，后台和没有计时的步骤不显示', async () => {
  const timing = { startedAtMs: 1_000, completedAtMs: 4_200 }
  const command = { kind: 'command', id: 'c', command: 'ls', output: '', status: 'completed', ...timing } as const
  const subagent = { kind: 'subagent', id: 's', toolCall: true, title: '子代理', status: '已完成', detail: '', ...timing } as const
  const show = async (item: TimedItem) => {
    await render(<StepDuration item={item} />)
    return host.textContent
  }
  expect(await show(command)).toBe('3.2s')
  // Agent 报告的用时不含等待审批，优先采用。
  expect(await show({ ...command, durationMs: 80 })).toBe('80ms')
  expect(await show({ kind: 'other', id: 'o', type: 'dynamicToolCall', summary: '搜索', ...timing })).toBe('3.2s')
  expect(await show(subagent)).toBe('3.2s')
  expect(await show({ ...command, background: true })).toBe('')
  expect(await show({ ...subagent, background: true })).toBe('')
  expect(await show({ ...command, completedAtMs: undefined })).toBe('')

  await show(command)
  expect(host.querySelector('[data-qn-tip]')).toBeNull()
  await show({ ...command, includesApproval: true })
  expect(host.querySelector('[data-qn-tip]')?.getAttribute('data-qn-tip')).toContain('包含等待审批的时间')
})

it('满 10 秒且有步骤计时的一轮显示时间条，展开后列出各类用时', async () => {
  const time: WorkTime = { thinking: 6_000, command: 12_000, tool: 0, subagent: 2_000, includesApproval: true }
  const show = (durationMs: number | null, work?: WorkTime) => render(<WorkGroup durationMs={durationMs} time={work} entries={[]} />)
  const bar = () => host.querySelector('summary [role="img"]')
  for (const [duration, work] of [[9_999, time], [20_000, undefined], [null, time]] as const) {
    await show(duration, work)
    expect(bar()).toBeNull()
  }

  await show(20_000, time)
  expect(bar()?.getAttribute('aria-label')).toBe('思考、回复与等待 6.0s, 命令 12s, 子代理 2.0s')
  expect(bar()?.getAttribute('data-qn-tip')?.split('\n').at(-1)).toBe('步骤用时包含等待审批的时间')
  const segments = [...bar()!.firstElementChild!.children] as HTMLElement[]
  expect(segments.map(({ style }) => style.flexGrow)).toEqual(['6000', '12000', '2000'])

  await act(async () => {
    host.querySelector('summary')!.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  })
  const legend = [...host.querySelectorAll('ul[aria-label="本轮用时"] li')]
  expect(legend.map((item) => item.textContent)).toEqual(['思考、回复与等待6.0s', '命令12s', '子代理2.0s'])
  // 图例和时间条用同一种颜色。
  legend.forEach((item, index) => {
    const tone = [...item.firstElementChild!.classList].find((name) => name.startsWith('bg-'))!
    expect(segments[index]!.classList.contains(tone)).toBe(true)
  })
})

it('可展开无工具步骤的速度摘要，显示估算依据和实际计数', async () => {
  await render(<WorkGroup durationMs={5000} entries={[]} tokenSpeed={{
    firstMs: 1000, input: 1200, cached: 1000, output: 240, generationMs: 3000, samples: 1,
  }} />)
  const summary = host.querySelector('summary')!
  expect(summary.textContent).not.toContain('平均输出')
  expect(summary.querySelector('[data-qn-tip="平均输出 ≈80.0 tok/s"]')?.textContent).toBe('≈80.0 tok/s')
  expect(summary.textContent).toContain('首请求输入 ≈200.0 tok/s')
  expect(host.querySelector('dl')).toBeNull()
  await act(async () => {
    summary.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  })
  expect(host.querySelector('dl')?.textContent).toContain('240 tokens')
  expect(host.querySelector('dl')?.textContent).toContain('平均输出速度≈80.0 tok/s')
  expect(host.textContent).toContain('含网络和排队时间')
})
