import { expect, it } from 'vitest'
import type { TerminalSubagent, TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { collectSubagents } from './subagents'
import { terminalSubagentEntries, terminalTaskCards, terminalTaskTree } from './terminalTaskTree'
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

it('子代理卡片带起止时间，运行中没有结束时间，旧数据不写字段', () => {
  const card = (task: Partial<TerminalSubagent>) => terminalTaskCards([{ ...agent, ...task }]).get('call')!
  expect(card({ status: 'completed', startedAt: 1000, updatedAt: 3000 })).toMatchObject({ startedAtMs: 1000, completedAtMs: 3000 })
  const working = card({ startedAt: 1000, updatedAt: 3000 })
  expect(working).toMatchObject({ startedAtMs: 1000 })
  expect(working).not.toHaveProperty('completedAtMs')
  const old = card({ status: 'completed' })
  expect(old).not.toHaveProperty('startedAtMs')
  expect(old).not.toHaveProperty('completedAtMs')
})

it('子代理面板按先序列出全部可达任务，嵌套任务紧跟父任务', () => {
  const entries = terminalSubagentEntries([
    { ...agent, id: 'nested', parentId: 'a', name: 'Plan', description: '', status: 'completed', result: 'done' },
    agent, { ...agent, id: 'orphan', parentId: 'gone' },
  ])
  expect(entries).toMatchObject([
    { key: 'terminal:a', name: 'Review', role: 'Explore', status: '运行中', task: 'Review',
      activity: [{ id: 'r', title: 'Read', status: '已完成', detail: 'main.ts' }] },
    { key: 'terminal:nested', name: 'Plan', role: '', status: '已完成', result: 'done' },
  ])
  expect(entries).toHaveLength(2)
})

it('聊天卡片与子代理面板使用同一条目标识，头像保持一致', () => {
  const card = terminalTaskCards([agent]).get('call')!
  expect(collectSubagents([{ ...card, id: 'spawn' }])[0]?.key).toBe(terminalSubagentEntries([agent])[0]?.key)
})
