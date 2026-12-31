import { describe, expect, it } from 'vitest'
import { findChatMessages } from './chatFind'
import type { ItemView } from './conversationState'

const items: ItemView[] = [
  { kind: 'user', id: 'first', text: '查找 AGENT' },
  { kind: 'agent', id: 'reply', text: '找 **Agent** 记录\n正文 agent', streaming: false },
  { kind: 'user', id: 'quote', text: '> 找 Agent 记录\n> 正文\n补充问题' },
  { kind: 'user', id: 'again', text: '> 找 Agent 记录\n> 正文' },
  { kind: 'agent', id: 'last', text: '找 Agent 记录 正文', streaming: false },
]

describe('当前对话查找', () => {
  it('按消息去重，忽略大小写，限定在可定位的条目', () => {
    expect(findChatMessages(items, ' Agent ', undefined, [{ key: 'first' }, { key: 'reply' }])).toEqual(['first', 'reply'])
    expect(findChatMessages(items, '  ')).toEqual([])
  })
  it('查找原文排除之前的引文副本、本条及后续消息，未找到来源时不跳转', () => {
    expect(findChatMessages(items, '找 Agent 记录\n正文', 'again')).toEqual(['reply'])
    expect(findChatMessages(items, '补充问题', 'again')).toEqual(['quote'])
    expect(findChatMessages(items, 'Agent', 'gone')).toEqual([])
  })
  it('向前加载后列出所有候选，不把重复文本推断为某一条消息', () => {
    expect(findChatMessages(items.slice(2), 'Agent', 'quote')).toEqual([])
    expect(findChatMessages(items, 'Agent', 'quote')).toEqual(['first', 'reply'])
  })
  it('locates quoted translations without matching earlier copies of the quote', () => {
    const translated: ItemView = { kind: 'user', id: 'translated', text: '> Earlier context\n\n补充问题', translation: {
      text: '> Earlier context\n\nAdditional question', language: 'English', model: 'test',
    } }
    const history = [translated, items[3]!]
    expect(findChatMessages(history, 'Additional question', 'again')).toEqual(['translated'])
    expect(findChatMessages(history, 'Earlier context', 'again')).toEqual([])
  })
})
