import { expect, it } from 'vitest'
import { parseHookNotice } from './hookNotice'

it('去掉 Hook 提示每行的重复前缀，保留全部正文', () => {
  expect(parseHookNotice('UserPromptSubmit says: Hindsight · goal\nUserPromptSubmit says: ↳ 第一条\n续行')).toEqual({
    event: 'UserPromptSubmit', summary: 'Hindsight · goal', body: 'Hindsight · goal\n↳ 第一条\n续行',
  })
  expect(parseHookNotice('PreToolUse:Bash says: 已检查\nStop says: 完成')).toEqual({
    event: 'PreToolUse:Bash、Stop', summary: '已检查', body: '已检查\n完成',
  })
})

it('普通提示和空 Hook 提示不识别', () => {
  for (const text of ['MCP 仍在连接', 'Claude says: hi', '说明\nStop says: 完成', 'Stop says: ']) {
    expect(parseHookNotice(text)).toBeNull()
  }
})
