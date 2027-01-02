// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BackgroundTaskList } from './BackgroundTaskList'
import type { BackgroundTasksState } from './backgroundTasksState'
import { TooltipProvider } from './primitives'

it('本轮结束后任务和后台命令都显示等待中，超过三项时折叠，断线时不计时也不能停止', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const startedAt = Date.now() - 60_000
  const state: BackgroundTasksState = {
    tasks: [
      { id: 'agent', type: 'local_agent', description: '检查构建', startedAt },
      { id: 'dev', type: 'local_bash', description: '开发服务', startedAt },
      { id: 'wake', type: 'claude_wakeup', description: '等待下次唤醒' },
      { id: 'flow', type: 'local_workflow', description: '发布流程', startedAt },
    ],
    items: [], scope: 'chat', agent: 'claude', connected: true, turnRunning: false,
    selectedKey: null, selectedTask: undefined, choose: vi.fn(), stopping: () => false, stopTask: vi.fn(async () => true),
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (change: Partial<BackgroundTasksState> = {}) => act(() => root.render(
    <TooltipProvider><BackgroundTaskList state={{ ...state, ...change }} visible /></TooltipProvider>))
  const rows = () => [...host.querySelectorAll('li')].map((row) => row.textContent)
  const button = (label: string) => [...host.querySelectorAll('button')].find(({ textContent }) => textContent === label)
  try {
    await render()
    expect(rows()).toEqual([
      expect.stringMatching(/^等待中 · 检查构建1m \d+s详情停止$/),
      expect.stringMatching(/^等待中 · 开发服务1m \d+s详情停止$/),
      '等待下次唤醒详情停止',
    ])
    await act(() => button('其余 1 项任务')!.click())
    expect(rows()).toHaveLength(4)
    await act(() => button('收起')!.click())
    expect(rows()).toHaveLength(3)

    await render({ turnRunning: true })
    expect(rows()[0]).toContain('运行中 · 检查构建')
    await render({ connected: false })
    expect(rows()[0]).toBe('连接已断开 · 检查构建详情停止')
    expect(button('停止')!.disabled).toBe(true)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
