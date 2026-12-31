import { expect, it } from 'vitest'
import { ForegroundTools } from './foregroundTools'

const start = (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } })
const stop = { type: 'stream_event', event: { type: 'message_stop' } }
const use = (batch: string, id: string, name = 'Bash', input = {}) =>
  ({ type: 'assistant', message: { id: batch, content: [{ type: 'tool_use', id, name, input }] } })
const done = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })

function after(...messages: Record<string, unknown>[]) {
  const tools = new ForegroundTools()
  for (const message of messages) tools.observe(message)
  return tools.movable()
}

it('moves commands and subagents only, and leaves calls already in the background', () => {
  expect(after(use('a', '1'))).toEqual(['1'])
  expect(after(use('a', '1', 'PowerShell'))).toEqual(['1'])
  expect(after(use('a', '1', 'Agent'))).toEqual(['1'])
  expect(after(use('a', '1', 'Edit'))).toEqual([])
  expect(after(use('a', '1', 'mcp__x__y'))).toEqual([])
  expect(after(use('a', '1', 'Bash', { run_in_background: true }))).toEqual([])
})

it('waits for the reply to finish streaming, since it may add calls to the batch', () => {
  expect(after(start('a'), use('a', '1'))).toEqual([])
  expect(after(start('a'), use('a', '1'), stop)).toEqual(['1'])
})

it('never moves a call that later calls in its batch wait on', () => {
  expect(after(use('a', '1'), use('a', '2', 'Edit'))).toEqual([])
  expect(after(use('a', '1'), use('a', '2'))).toEqual(['2'])
  expect(after(use('a', '1'), use('a', '2'), done('2'))).toEqual(['1'])
})

it('ignores tools inside subagents and forgets finished calls', () => {
  expect(after({ ...use('a', '1'), parent_tool_use_id: 'agent' })).toEqual([])
  expect(after(use('a', '1'), done('1'))).toEqual([])
  expect(after(use('a', '1'), { type: 'result' })).toEqual([])
  expect(after(use('a', '1'), start('b'))).toEqual([])
})
