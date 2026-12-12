// @vitest-environment jsdom
import type { RelatedTask, TerminalSubagent } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RelatedTasks, TerminalTaskTree } from './TerminalTaskTree'

const agent: TerminalSubagent = {
  id: 'internal-id', name: 'Explore', description: 'Review', status: 'working',
  activity: [{ id: 'r', status: 'completed', tool: 'Read', summary: 'main.ts' }],
}
const task: RelatedTask = {
  key: 'only-identifiers', title: 'Test command', agent: 'pi', host: 'SSH 2', project: 'QA',
  status: '已完成', result: 'All tests passed', updatedAt: 1,
}
let root: ReturnType<typeof createRoot>
let back: (() => void) | undefined
const register = (callback: () => void) => {
  back = callback
  return () => { back = undefined }
}
const render = (tasks: TerminalSubagent[], options = [task]) => act(() => {
  root.render(<TerminalTaskTree tasks={tasks} registerBackHandler={register}>
    <RelatedTasks scope="test" options={options} />
  </TerminalTaskTree>)
})
function click(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find((node) =>
    node.getAttribute('aria-label') === label || node.textContent?.includes(label))
  expect(button).toBeTruthy()
  act(() => button!.click())
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('子任务可折叠，进度更新后保留展开位置，系统返回关闭面板', () => {
  const nested = { ...agent, id: 'nested', description: 'Inspect', parentId: agent.id }
  render([agent, nested])
  click('任务树')
  expect(document.body.textContent).toContain('Inspect')
  expect(document.body.textContent).not.toContain('internal-id')
  click('下级任务 · Review')
  expect(document.body.textContent).not.toContain('Inspect')
  click('Review')
  expect(document.body.textContent).toContain('main.ts')
  render([{ ...agent, result: 'finished', status: 'completed' }, nested])
  expect(document.body.textContent).toContain('finished')
  expect(document.body.textContent).not.toContain('Inspect')
  expect(document.body.textContent).toContain('1/2')
  act(() => back!())
  expect(document.querySelector('dialog')).toBeNull()
  expect(back).toBeUndefined()
})

it('按显式选择关联不同目标的会话，只保存 ID。失去原项目可见性后不展示旧内容', () => {
  render([])
  click('任务树')
  click('关联其他对话')
  click('Test command')
  expect(localStorage.getItem('test')).toBe('["only-identifiers"]')
  click('关闭')
  click('任务树')
  click('Test command')
  expect(document.body.textContent).toContain('All tests passed')
  render([], [])
  expect(document.body.textContent).not.toContain('All tests passed')
  expect(document.body.textContent).not.toContain('SSH 2')
  click('解除关联 · 对话尚未加载或不可用')
  expect(localStorage.getItem('test')).toBeNull()
})
