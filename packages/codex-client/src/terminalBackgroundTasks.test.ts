import { expect, it } from 'vitest'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { mergeTaskEnds, terminalBackgroundTasks } from './terminalBackgroundTasks'
import { terminalTranscriptItems } from './terminalTranscript'

const run = (id: string, command: string, description?: string): TerminalTranscriptEntry[] => [
  { id: `${id}-call`, kind: 'tool', toolId: id, name: 'Bash', command, ...(description ? { description } : {}) },
  { id: `${id}-result`, kind: 'toolResult', toolId: id, text: '已启动', backgroundTask: { id: `task-${id}`, startedAt: 5 } },
]

it('列出未结束的后台命令，收到通知后移除', () => {
  const entries = [...run('a', 'pnpm dev', '启动开发服务'), ...run('b', 'pnpm test')]
  expect(terminalBackgroundTasks(entries, [])).toEqual([
    { id: 'task-a', type: 'local_bash', description: '启动开发服务', itemId: 'a-call', command: 'pnpm dev', startedAt: 5 },
    { id: 'task-b', type: 'local_bash', description: 'pnpm test', itemId: 'b-call', command: 'pnpm test', startedAt: 5 },
  ])
  expect(terminalBackgroundTasks(entries, [{ id: 'task-a', status: 'stopped' }])?.map(({ id }) => id)).toEqual(['task-b'])
  expect(terminalBackgroundTasks(entries.slice(0, 2), [{ id: 'task-a', status: 'completed', exitCode: 0 }])).toBeUndefined()
})

it('后台命令结束后用通知里的退出码，运行中和被停止时没有退出码', () => {
  const exit = (ends: Parameters<typeof terminalTranscriptItems>[2]) =>
    terminalTranscriptItems(run('a', 'pnpm test'), [], ends).map((item) => item.kind === 'command' && item.exitCode)
  expect(exit([])).toEqual([undefined])
  expect(exit([{ id: 'task-a', status: 'stopped' }])).toEqual([undefined])
  expect(exit([{ id: 'task-a', status: 'completed', exitCode: 0 }])).toEqual([0])
  expect(exit([{ id: 'task-a', status: 'failed', exitCode: 2 }])).toEqual([2])
})

it('重复的结束通知不产生新数组', () => {
  const ends = mergeTaskEnds([], [{ id: 'a', status: 'completed', exitCode: 0 }, { id: 'a', status: 'completed', exitCode: 0 }])
  expect(ends).toHaveLength(1)
  expect(mergeTaskEnds(ends, [{ id: 'a', status: 'stopped' }])).toBe(ends)
  expect(mergeTaskEnds(ends, undefined)).toBe(ends)
})
