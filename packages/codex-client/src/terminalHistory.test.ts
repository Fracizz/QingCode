import { expect, it } from 'vitest'
import { terminalHistory } from './terminalHistory'

it('只允许完整的普通用户正文重发，图片须完整内嵌，恢复卡、截短正文和图片摘要不能作为普通提问', () => {
  const history = terminalHistory([
    { id: 'question', kind: 'user', text: '原始正文' },
    { id: 'image', kind: 'user', text: '看看', imageCount: 1 },
    { id: 'embedded', kind: 'user', text: '[Image #3] 看看', imageCount: 1, images: ['data:image/png;base64,AA=='] },
    { id: 'partial', kind: 'user', text: '看看', imageCount: 2, images: ['data:image/png;base64,AA=='] },
    { id: 'truncated', kind: 'user', text: '截短正文…', bodyDigest: 'long' },
    { id: 'command', kind: 'user', text: ' /model' },
    { id: 'shell', kind: 'user', text: '!ls' },
    { id: 'answer', kind: 'tool', name: 'AskUserQuestion', toolId: 'q' },
  ])
  expect([...history.editable]).toEqual(['question', 'embedded'])
  expect(history.interruptedUserId).toBeUndefined()
})

it('技能调用与主聊一致可改了重发，保留命令和嵌套指令仍不可编辑', () => {
  const history = terminalHistory([
    { id: 'skill', kind: 'user', text: '/commit-push all' },
    { id: 'bare', kind: 'user', text: '/commit-push' },
    { id: 'scoped', kind: 'user', text: '/qn:package beta' },
    { id: 'reserved', kind: 'user', text: '/rewind' },
    { id: 'nested', kind: 'user', text: '/commit-push /login' },
    { id: 'shellArg', kind: 'user', text: '/commit-push !ls' },
    { id: 'multiline', kind: 'user', text: '/commit-push all\n再打包' },
    { id: 'withImage', kind: 'user', text: '/commit-push all', imageCount: 1 },
  ])
  expect([...history.editable]).toEqual(['skill', 'bare', 'scoped', 'multiline'])
  expect(history.interruptedUserId).toBeUndefined()
})

it('仅明确中断的最新提问可继续，后续回复或新的提问撤回旧入口', () => {
  const entries = [
    { id: 'first', kind: 'user', text: '原始问题' },
    { id: 'message', kind: 'assistant', text: '中途回复' },
    { id: 'stop', kind: 'interruption' },
    { id: 'tool', kind: 'toolResult', text: '已中断', toolId: 'tool', interrupted: true },
  ] as const
  expect(terminalHistory(entries).interruptedUserId).toBe('first')
  expect(terminalHistory(entries.slice(1)).interruptedUserId).toBeUndefined()
  expect(terminalHistory([...entries, { id: 'second', kind: 'user', text: '继续' }]).interruptedUserId).toBeUndefined()
  expect(terminalHistory([...entries, { id: 'later', kind: 'assistant', text: '恢复' }]).interruptedUserId).toBeUndefined()
})
