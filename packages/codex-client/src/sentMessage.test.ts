import { expect, it } from 'vitest'
import { asyncQuestionReply } from './asyncQuestions'
import type { UserInput } from './codex-types'
import { itemViewFromRaw, userItemFromInput } from './conversationItems'
import { joinDraftQuotes, sentMessageParts, splitDraftQuotes, splitSentInlineCode, terminalSkillMessage } from './sentMessage'

it('已提交的多题回答按原始对应关系显示，答案可有多个段落或包含引用', () => {
  const reply = asyncQuestionReply([
    { id: 'first', question: '第一个问题', header: '', isOther: true, isSecret: false, multiSelect: false, options: [] },
    { id: 'second', question: '第二个问题', header: '', isOther: true, isSecret: false, multiSelect: false, options: [] },
  ], { first: ['第一段\n\n> 引用\n\n第二段'], second: ['另一条回答'] })
  const input = [{ type: 'text', text: reply, text_elements: [] }] satisfies UserInput[]
  for (const item of [
    userItemFromInput('local', input),
    itemViewFromRaw({ type: 'userMessage', id: 'saved', content: input }, 0, false),
  ]) {
    expect(item.kind).toBe('user')
    if (item.kind !== 'user') throw new Error('Expected a user message')
    expect(sentMessageParts(item.text, [], item.answeredQuestions)).toEqual([
      { kind: 'answer', quote: '第一个问题', text: '第一段\n\n> 引用\n\n第二段' },
      { kind: 'answer', quote: '第二个问题', text: '另一条回答' },
    ])
  }
})

it('旧消息识别多条引用和评论，保留代码缩进、空行与后续正文', () => {
  const text = '> 文件\r\n> \r\n>   const a = 1\r\n这里要改\r\n下一行\r\n\r\n> 另一个文件\r\n\r\n请一起检查\r\n\r\n> 正文中的引用'
  expect(sentMessageParts(text, ['review'])).toEqual([
    { kind: 'text', text: '/review' },
    { kind: 'annotation', quote: '文件\n\n  const a = 1', text: '这里要改\n下一行' },
    { kind: 'annotation', quote: '另一个文件', text: '' },
    { kind: 'text', text: '请一起检查\n\n> 正文中的引用' },
  ])
  expect(sentMessageParts('命令：\n> echo 1', [])).toEqual([{ kind: 'text', text: '命令：\n> echo 1' }])
})

it('终端技能的引用接在参数后面，未知命令和放不下引用的旧服务不当技能提交', () => {
  const skill = { name: 'deploy', description: '', scope: 'user' as const }
  const skills = [{ ...skill, multilineArgs: true as const }]
  const quotes = [{ quote: '/原文', comment: '看这里' }]
  expect(terminalSkillMessage('/deploy ', quotes, skills)).toBe('/deploy > /原文\n看这里')
  expect(terminalSkillMessage('/deploy all', quotes, skills)).toBe('/deploy all\n\n> /原文\n看这里')
  expect(terminalSkillMessage('/deploy all', [], skills)).toBe('/deploy all')
  expect(terminalSkillMessage('/unknown', quotes, skills)).toBeUndefined()
  expect(terminalSkillMessage('/deploy all', quotes, [skill])).toBeUndefined()
})

it('保留不成对的反引号并识别成对的行内代码', () => {
  expect(splitSentInlineCode('`src/a.ts` 和 `未闭合')).toEqual([
    { text: 'src/a.ts', code: true },
    { text: ' 和 `未闭合' },
  ])
})

it('编辑草稿把开头的引用拆成卡片，拼回时与原文一致，技能命令仍在最前', () => {
  const text = '> 原 AI 容器已恢复\n> 第二行\n修改部署技能\n\n> 另一段\n\n请一起处理'
  const split = splitDraftQuotes(text, ['deploy'])
  expect(split).toEqual({
    quotes: [{ quote: '原 AI 容器已恢复\n第二行', comment: '修改部署技能' }, { quote: '另一段', comment: '' }],
    body: '/deploy 请一起处理',
  })
  expect(joinDraftQuotes(split.quotes, split.body, ['deploy'])).toBe(`/deploy ${text}`)
  expect(joinDraftQuotes(split.quotes, '$deploy 请一起处理', ['deploy'])).toBe(`$deploy ${text}`)
  expect(joinDraftQuotes([], 'only', [])).toBe('only')
  expect(joinDraftQuotes([{ quote: 'q', comment: ' c ' }], '', [])).toBe('> q\nc')
  expect(splitDraftQuotes('普通消息', [])).toEqual({ quotes: [], body: '普通消息' })
})
