import { expect, it } from 'vitest'
import type { TerminalSubagent, TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ThreadView } from './conversationState'
import { readTaskLinks, relatedTask, taskLinkScope, terminalTaskTree } from './terminalTaskTree'
import { terminalTranscriptItems } from './terminalTranscript'

const agent: TerminalSubagent = {
  id: 'a', name: 'Explore', description: 'Review', toolId: 'call', status: 'working',
  activity: [{ id: 'r', status: 'completed', tool: 'Read', summary: 'main.ts' }],
}

it('按父任务 ID 关联乱序数据，排除缺失父级、环和重复身份', () => {
  const result = terminalTaskTree([
    { ...agent, id: 'nested', parentId: 'a' }, { ...agent, id: 'orphan', parentId: 'gone' }, agent,
    { ...agent, id: 'x', parentId: 'y' }, { ...agent, id: 'y', parentId: 'x' },
    { ...agent, id: 'd' }, { ...agent, id: 'd' }, { ...agent, id: 'dc', parentId: 'd' },
  ])
  expect(result).toMatchObject([{ task: { id: 'a' }, children: [{ task: { id: 'nested' } }] }])
})

it('仅在唯一关联的根工具上展示子代理，启动回执不覆盖真实状态', () => {
  const entries: TerminalTranscriptEntry[] = [
    { kind: 'tool', id: 'spawn', toolId: 'call', name: 'Agent' },
    { kind: 'toolResult', id: 'ack', toolId: 'call', text: 'launched' },
    { kind: 'interruption', id: 'stop' },
  ]
  expect(terminalTranscriptItems(entries, [agent])[0]).toMatchObject({
    kind: 'subagent', id: 'spawn', name: 'Review', status: '运行中',
    activity: [{ id: 'r', title: 'Read', status: '已完成', detail: 'main.ts' }],
  })
  expect(terminalTranscriptItems(entries, [{ ...agent, status: 'completed', result: 'OK' }])[0])
    .toMatchObject({ kind: 'subagent', status: '已完成', result: 'OK' })
  for (const tasks of [undefined, [agent, { ...agent, id: 'other' }], [{ ...agent, parentId: 'gone' }]]) {
    expect(terminalTranscriptItems(entries, tasks)[0]).toMatchObject({ kind: 'other', toolDetails: { result: 'launched' } })
  }
})

it('缺少子会话时后台启动回执不显示为已完成，也不展示原始回执', () => {
  const items = terminalTranscriptItems([
    { kind: 'tool', id: 'spawn', toolId: 'call', name: 'Task' },
    { kind: 'toolResult', id: 'ack', toolId: 'call', text: 'private-id', background: true },
  ])
  expect(items).toMatchObject([{ kind: 'subagent', status: '状态未知' }])
  expect(JSON.stringify(items)).not.toContain('private-id')
})

it('只显示最近一轮已有的明确结果，不将 SDK 结果挂到正在接管的终端', () => {
  const view: ThreadView = {
    id: 'chat', activeTurnId: null, status: 'idle', activity: 'completed', pendingApprovals: [],
    items: [{ kind: 'agent', id: 'reply', text: 'first', streaming: false }],
    turns: [{ id: 't1', startedAtMs: 1, durationMs: 20, outcome: 'completed', itemIds: ['reply'] }],
  }
  const source = {
    project: { id: 'proj', targetId: 'ssh', name: 'project' }, host: 'Server', connected: true,
    thread: { id: 'chat', title: 'task', agent: 'codex' as const, updatedAt: 12 }, threads: { chat: view },
  }
  expect(relatedTask(source)).toMatchObject({ result: 'first', durationMs: 20, status: '已完成' })
  expect(relatedTask({ ...source, terminal: { busy: true } })).toMatchObject({ result: undefined, status: '运行中' })
  expect(relatedTask({ ...source, connected: false }).status).toBe('项目主机未连接')
  view.turns?.push({ id: 't2', startedAtMs: 23, durationMs: null, itemIds: [] })
  expect(relatedTask(source).result).toBeUndefined()
  view.turns = [{ id: 't3', startedAtMs: 33, durationMs: 12, itemIds: [], error: 'failed' }]
  expect(relatedTask(source).result).toBe('failed')
})

it('仅保存地址，在不同电脑、目标、项目、会话之间隔离，忽略损坏的关联', () => {
  const scope = taskLinkScope('pc', 'target', 'project', 'chat')
  expect(new Set([
    scope, taskLinkScope('other', 'target', 'project', 'chat'), taskLinkScope('pc', 'other', 'project', 'chat'),
    taskLinkScope('pc', 'target', 'other', 'chat'), taskLinkScope('pc', 'target', 'project', 'other'),
  ]).size).toBe(5)
  expect(readTaskLinks('{"')).toEqual([])
  expect(readTaskLinks('["x","x",{},null,"y"]')).toEqual(['x', 'y'])
})
