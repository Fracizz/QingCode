import { expect, it } from 'vitest'
import { appendImageNote, imagePlaceholder, removePlaceholder } from './attachmentText'
import { editQueuedMessage, editUserMessage, queuedMessageDraft, splitUserText, userMessageDraft } from './userText'
import { splitComposerTokens } from './skillTokens'

const firstImage = { type: 'image', url: 'data:image/png;base64,AA==' } as const
const secondImage = { type: 'image', url: 'data:image/png;base64,AQ==' } as const

it('定时任务的 Codex 回显保留一个美元前缀技能标记，编辑时保留对应技能', () => {
  const skill = { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' } as const
  const item = { kind: 'user' as const, id: 'scheduled', text: '$review 检查进展', skills: ['review'], inputExtras: [skill] }
  const draft = userMessageDraft(splitUserText(item.text, item.skills))
  expect(draft).toBe(item.text)
  expect(splitComposerTokens(draft, null, [skill], true)).toEqual([
    { text: '$review', kind: 'skill' }, { text: ' 检查进展', kind: 'text' },
  ])
  expect(editUserMessage(item, '$review 汇报进展')).toEqual({ text: '$review 汇报进展', attachments: [skill] })
  expect(editUserMessage(item, '汇报进展').attachments).toEqual([])
})

it('编辑桥接历史时保留原有的技能位置、参数和附件说明', () => {
  const draft = '/review all 先检查  /review all 再检查'
  const notes = '附图编号（按本条消息中图片的先后顺序）：\n1. [first.png]\n\n附件文件（请按需读取）：\n- notes.txt: /work/notes.txt'
  const text = `/review ${draft}\n\n${notes}`
  const item = { kind: 'user' as const, id: 'message', text, inputExtras: [firstImage] }
  expect(userMessageDraft(splitUserText(text))).toBe(draft)
  expect(editUserMessage(item, draft)).toEqual({ text, attachments: [firstImage] })
  expect(editUserMessage(item, draft.replace('再检查', '打包')).text)
    .toBe(`/review /review all 先检查  /review all 打包\n\n${notes}`)
  expect(editUserMessage(item, '继续检查').text).toBe(`继续检查\n\n${notes}`)
})

it('恢复排队图片的文件名和短标签，移除图片时更新编号并保留文件附件', () => {
  const longName = 'a-long-filename-for-a-screenshot.png'
  const file = { type: 'mention', name: 'notes.txt', path: '/work/notes.txt' } as const
  const fileNote = '附件文件（请按需读取）：\n- notes.txt: /work/notes.txt'
  const text = `${appendImageNote(`对比 [first.png] [${longName}]`, ['first.png', longName])}\n\n${fileNote}`
  const input = [file, firstImage, secondImage]
  const draft = queuedMessageDraft(text, input)
  expect(draft.text).toBe(`对比 [first.png] ${imagePlaceholder(longName)}`)
  expect(draft.images.map(({ index, name }) => [index, name])).toEqual([[1, 'first.png'], [2, longName]])
  expect(editQueuedMessage(text, removePlaceholder(draft.text, 'first.png'), input, [], [1])).toEqual({
    text: `${appendImageNote(`对比 [${longName}]`, [longName])}\n\n${fileNote}`,
    input: [file, secondImage],
  })
})

it('没有文件名的旧纯图片消息可预览和移除，保留的图片仍可单独发送', () => {
  const input = [firstImage, secondImage]
  const draft = queuedMessageDraft('', input)
  expect(draft.text).toBe('[image.png] [image-2.png]')
  expect(editQueuedMessage('', '[image-2.png]', input, [], [0])).toEqual({ text: '', input: [secondImage] })
})
