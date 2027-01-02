import { expect, it } from 'vitest'
import { visibleUserMessageText } from '@qn/codex-client'
import { InlineHtmlGuide } from './inlineHtmlGuide'

const turn = (text: string, threadId = 't1', method = 'turn/start') =>
  ({ id: 1, method, params: { threadId, input: [{ type: 'text', text, text_elements: [] }] } })
const textOf = (msg: Record<string, unknown>) => (msg.params as ReturnType<typeof turn>['params']).input[0]!.text

it('每个对话只说明一次，界面看不到说明，压缩或回退后重新说明', () => {
  const guide = new InlineHtmlGuide(() => true)
  const first = guide.apply('local', 'claude', turn('画个图'))
  expect(textOf(first)).toContain('"inline")')
  expect(visibleUserMessageText((first.params as ReturnType<typeof turn>['params']).input)).toBe('画个图')
  const second = turn('继续')
  expect(guide.apply('local', 'claude', second)).toBe(second)
  expect(textOf(guide.apply('local', 'claude', turn('另一个对话', 't2')))).toContain('inline')
  expect(textOf(guide.apply('ssh', 'claude', turn('另一台机器')))).toContain('inline')

  guide.observe('local', 'claude', { method: 'item/completed', params: { threadId: 't1', item: { type: 'agentMessage' } } })
  expect(guide.apply('local', 'claude', second)).toBe(second)
  guide.observe('local', 'claude', { method: 'item/completed', params: { threadId: 't1', item: { type: 'contextCompaction' } } })
  expect(textOf(guide.apply('local', 'claude', second))).toContain('inline')
  guide.observe('local', 'claude', { method: 'thread/reverted', params: { threadId: 't1' } })
  expect(textOf(guide.apply('local', 'claude', second))).toContain('inline')
})

it('关闭设置、斜杠命令和引导消息不附说明，开启后立即生效', () => {
  let enabled = false
  const guide = new InlineHtmlGuide(() => enabled)
  const message = turn('你好')
  expect(guide.apply('local', 'codex', message)).toBe(message)
  enabled = true
  for (const skipped of [turn('/compact'), turn('改一下', 't1', 'turn/steer')]) expect(guide.apply('local', 'codex', skipped)).toBe(skipped)
  expect(textOf(guide.apply('local', 'codex', message))).toContain('inline')
})
