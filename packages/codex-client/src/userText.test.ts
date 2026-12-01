import { expect, it } from 'vitest'
import { appendImageNote, imagePlaceholder, removePlaceholder } from './attachmentText'
import { editQueuedMessage, queuedMessageDraft } from './userText'

const firstImage = { type: 'image', url: 'data:image/png;base64,AA==' } as const
const secondImage = { type: 'image', url: 'data:image/png;base64,AQ==' } as const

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
