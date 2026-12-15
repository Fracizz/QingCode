import { describe, expect, it } from 'vitest'
import { parseClaudeHookBody } from './claudeHookStatus'
import { ClaudeLiveReply } from './claudeLiveReply'

const display = (messageId: string, index: number, delta: string, extra = {}) => parseClaudeHookBody('MessageDisplay',
  JSON.stringify({ hook_event_name: 'MessageDisplay', session_id: 's', message_id: messageId, index, final: false, delta, ...extra }), true)

describe('ClaudeLiveReply', () => {
  it('按序号拼接各批正文，缺口之后的内容等补齐再显示', () => {
    const reply = new ClaudeLiveReply()
    expect(reply.hook(display('a', 0, '第一行\n'))).toBe(true)
    reply.hook(display('a', 2, '第三行'))
    expect(reply.current).toEqual({ id: 'a', text: '第一行\n' })
    reply.hook(display('a', 1, '第二行\n'))
    expect(reply.current).toEqual({ id: 'a', text: '第一行\n第二行\n第三行' })
    expect(reply.hook(display('a', 1, '重复'))).toBe(false)
  })

  it('新消息替换旧消息，迟到批次、子任务和超长内容不显示', () => {
    const reply = new ClaudeLiveReply()
    reply.hook(display('a', 0, '旧'))
    reply.hook(display('b', 0, '新'))
    expect(reply.hook(display('a', 1, '迟到'))).toBe(false)
    expect(reply.hook(display('c', 0, '子任务', { agent_id: 'x' }))).toBe(false)
    expect(reply.hook(display('b', 1, 'x'.repeat(200_000)))).toBe(false)
    expect(reply.current).toEqual({ id: 'b', text: '新' })
  })

  it.each(['UserPromptSubmit', 'PreToolUse', 'Stop', 'StopFailure', 'SessionStart', 'SessionEnd'] as const)('%s 后撤下', (name) => {
    const reply = new ClaudeLiveReply()
    reply.hook(display('a', 0, '正文'))
    reply.hook({ name, agentId: 'sub' })
    expect(reply.current).toBeDefined()
    reply.hook({ name })
    expect(reply.current).toBeUndefined()
    expect(reply.hook(display('a', 1, '迟到'))).toBe(false)
  })

  it('字段不完整时忽略', () => {
    for (const body of ['{}', '{"message_id":"a","index":-1,"delta":"x"}', '{"message_id":"a","index":0,"delta":1}']) {
      expect(parseClaudeHookBody('MessageDisplay', body, true)).toEqual({ name: 'MessageDisplay' })
    }
  })
})
