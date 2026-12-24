import { expect, it } from 'vitest'
import { addDraftQuote, quoteView, REPLY_FULL_LENGTH, REPLY_OPENING_LENGTH, replyQuote } from './replyQuote'
import { joinDraftQuotes, sentMessageParts, splitDraftQuotes } from './sentMessage'

it('短回复带全文，发送后仍能识别为回复', () => {
  const text = '第一段\r\n\r\n- 列表'
  const sent = joinDraftQuotes([{ quote: replyQuote(text), comment: '' }], '继续', [])
  expect(sent).toBe('> 回复你之前的这条消息：\n> 第一段\n> \n> - 列表\n\n继续')
  const [part, body] = sentMessageParts(sent, [])
  expect(body).toEqual({ kind: 'text', text: '继续' })
  expect(quoteView(part!.kind === 'annotation' ? part!.quote : '')).toMatchObject({ reply: true, label: '回复', text: '第一段\n\n- 列表' })
  // 编辑重发拆开再拼回，标记不丢。
  const { quotes, body: rest } = splitDraftQuotes(sent, [])
  expect(joinDraftQuotes(quotes, rest, [])).toBe(sent)
})

it('超长回复只带开头并标明，不截断表情', () => {
  expect(quoteView(replyQuote('a'.repeat(REPLY_FULL_LENGTH))).text).toHaveLength(REPLY_FULL_LENGTH)
  const text = 'a'.repeat(REPLY_OPENING_LENGTH - 1) + '😀' + 'b'.repeat(REPLY_FULL_LENGTH)
  const quote = replyQuote(text)
  expect(quote).toContain('以下只是开头')
  expect(quoteView(quote)).toMatchObject({ source: 'a'.repeat(REPLY_OPENING_LENGTH - 1), text: 'a'.repeat(REPLY_OPENING_LENGTH - 1) + '…' })
})

it('空回复不产生引用，普通引用原样显示', () => {
  expect(replyQuote(' \n')).toBe('')
  expect(quoteView('原文')).toEqual({ reply: false, label: '引用原文', text: '原文', source: '原文' })
})

it('新的回复替换旧回复，保留划词引用', () => {
  const first = { quote: replyQuote('一') }
  const second = { quote: replyQuote('二') }
  const selected = { quote: '划词' }
  const quotes = addDraftQuote(addDraftQuote([], first), selected)
  expect(quotes).toEqual([first, selected])
  expect(addDraftQuote(quotes, second)).toEqual([selected, second])
})
