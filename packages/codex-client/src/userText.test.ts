import { expect, it } from 'vitest'
import { appendImageNote, imagePlaceholder, orderReferencedImages, removePlaceholder, terminalImageNames } from './attachmentText'
import { editQueuedMessage, editUserMessage, queuedMessageDraft, splitUserText, stripImageNote, userMessageDraft } from './userText'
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

it('编辑已发消息时移除图片会重新编号，并保留其余图片和文件说明', () => {
  const file = '附件文件（请按需读取）：\n- notes.txt: /work/notes.txt'
  const names = ['a.png', 'b.png', 'c.png']
  const thirdImage = { type: 'localImage', path: '/tmp/c.png' } as const
  const text = `${appendImageNote('看 [a.png] [b.png] [c.png]', names)}\n\n${file}`
  const item = { kind: 'user' as const, id: 'm', text, images: ['1', '2', '3'], inputExtras: [firstImage, secondImage, thirdImage] }
  expect(editUserMessage(item, '看 [a.png] [c.png]', [1])).toEqual({
    text: `${appendImageNote('看 [a.png] [c.png]', ['a.png', 'c.png'])}\n\n${file}`, attachments: [firstImage, thirdImage] })
  expect(editUserMessage(item, '看 [b.png]', [0, 2])).toEqual({ text: `看 [b.png]\n\n${file}`, attachments: [secondImage] })
})

it('编辑已发消息时新加的图片排在原图之后，无法直接对应时补编号', () => {
  const plain = { kind: 'user' as const, id: 'm', text: 'fix' }
  const added = [{ name: 'image.png', dataUrl: firstImage.url }]
  expect(editUserMessage(plain, 'fix [image.png]', [], added)).toEqual({ text: 'fix [image.png]', attachments: [firstImage] })
  const file = '附件文件（请按需读取）：\n- notes.txt: /work/notes.txt'
  const item = { ...plain, text: `看图\n\n${file}`, images: [firstImage.url], inputExtras: [firstImage] }
  const second = [{ name: 'image-2.png', dataUrl: secondImage.url }]
  expect(editUserMessage(item, '看图 [image-2.png]', [], second)).toEqual({
    text: `${appendImageNote('看图 [image-2.png]', ['image.png', 'image-2.png'])}\n\n${file}`, attachments: [firstImage, secondImage] })
  expect(editUserMessage(item, '看图 [image-2.png]', [0], second)).toEqual({
    text: `看图 [image-2.png]\n\n${file}`, attachments: [secondImage] })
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

it('排队编辑补图时按最终引用更新编号，保留技能、旧图和资源引用', () => {
  const skill = { type: 'skill', name: 'review', path: '/skills/review' } as const
  const resource = { type: 'mention', name: 'docs', path: 'app://docs' } as const
  const file = { type: 'mention', name: 'old.txt', path: '/work/old.txt' } as const
  const name = 'a-long-filename-for-a-screenshot.png'
  const dataUrl = secondImage.url
  const result = editQueuedMessage('看 [old.png] [old.txt]', `/review 看 ${imagePlaceholder(name)} [old.png]`,
    [skill, firstImage, resource, file], [], [2, 3], [{ name, dataUrl }])
  expect(result).toEqual({
    text: appendImageNote(`/review 看 [${name}] [old.png]`, ['old.png', name]),
    input: [skill, firstImage, resource, secondImage],
  })
})

it('排队编辑替换成纯附件消息时只提交图片和文件，移除原图且不发送标签正文', () => {
  const file = { name: 'notes.txt', path: '/work/notes.txt' }
  expect(editQueuedMessage('看 [old.png]', '[new.png] [notes.txt]', [firstImage], [], [0],
    [{ name: 'new.png', dataUrl: secondImage.url }, file])).toEqual({
    text: '', input: [secondImage, { type: 'mention', ...file }],
  })
})

it('没有文件名的旧纯图片消息可预览和移除，保留的图片仍可单独发送', () => {
  const input = [firstImage, secondImage]
  const draft = queuedMessageDraft('', input)
  expect(draft.text).toBe('[image.png] [image-2.png]')
  expect(editQueuedMessage('', '[image-2.png]', input, [], [0])).toEqual({ text: '', input: [secondImage] })
})

it('单图消息不追加附图编号，回读时按正文里唯一的图片引用还原文件名', () => {
  const longName = 'a-long-filename-for-a-screenshot.png'
  const text = appendImageNote(`看 [${longName}] 这里`, [longName])
  expect(text).toBe(`看 [${longName}] 这里`)
  expect(splitUserText(text, [], 1).images).toEqual([longName])
  // 旧消息仍带编号时照常解析。
  expect(splitUserText(`看 [x.png]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [x.png]`, [], 1)).toMatchObject({ text: '看 [x.png]', images: ['x.png'] })
  const draft = queuedMessageDraft(text, [firstImage])
  expect(draft.text).toBe(`看 ${imagePlaceholder(longName)} 这里`)
  expect(draft.images.map(({ name }) => name)).toEqual([longName])
})

it('引用与图片数量不同、只有普通文本或不知道图片数时不推断文件名', () => {
  expect(splitUserText('对比 [a.png] 和 [b.png]', [], 1).images).toEqual([])
  expect(splitUserText('保留 [普通文本]', [], 1).images).toEqual([])
  expect(splitUserText('看 [a.png]', [], 2).images).toEqual([])
  expect(splitUserText('看 [a.png]').images).toEqual([])
})

it('多图按引用顺序发送时不追加编号，回读时按引用顺序还原文件名', () => {
  const names = ['a.png', 'b.png', 'c.png']
  for (const text of ['对比 [a.png] 和 [b.png] 再看 [c.png]', '[a.png] [b.png]，重点是 [a.png] 和 [c.png]']) {
    expect(appendImageNote(text, names)).toBe(text)
  }
  expect(splitUserText('对比 [a.png] 和 [b.png]，重点看 [a.png]', [], 2).images).toEqual(['a.png', 'b.png'])
  // 合并的排队消息里，不同图片可以同名。
  expect(appendImageNote('[image.png] 一\n\n[image.png] 二', ['image.png', 'image.png'])).not.toContain('附图编号')
  // 顺序对不上、只引用了一部分，或夹有没附上的图片名时仍给出编号。
  expect(appendImageNote('先看 [a.png]', names)).toContain('3. [c.png]')
  expect(appendImageNote('[b.png] [a.png]', ['a.png', 'b.png'])).toContain('2. [b.png]')
  expect(appendImageNote('[别处.png] [a.png]', ['a.png', 'b.png'])).toContain('1. [a.png]')
})

it('图片按引用顺序排列，同时识别短标签，只引用一部分时保持原顺序', () => {
  const long = 'a-long-filename-for-a-screenshot.png'
  const order = (text: string, names: string[]) => orderReferencedImages(text, names.map((name) => ({ name }))).map(({ name }) => name)
  expect(order(`${imagePlaceholder(long)} 和 [b.png]，重点看 [b.png]`, ['b.png', long])).toEqual([long, 'b.png'])
  expect(order('只看 [image-2.png]', ['image.png', 'image-2.png'])).toEqual(['image.png', 'image-2.png'])
})

it('终端图片按文件名还原，重名时按引用顺序，仍不确定则按添加顺序编号', () => {
  expect(terminalImageNames('只看 [image-2.png]', ['D:\\a\\image.png', '/b/image-2.png'])).toEqual(['image.png', 'image-2.png'])
  expect(terminalImageNames('[image-2.png] 对比 [image.png]', ['/b/image.png', '/a/image.png'])).toEqual(['image-2.png', 'image.png'])
  expect(terminalImageNames('只看 [image-2.png]', ['/a/image.png', '/b/image.png'])).toEqual(['image.png', 'image-2.png'])
  // CLI 退回的图片改存为 1.png、2.png，仍以正文引用为准。
  expect(terminalImageNames('[a.png] [b.png]', ['/cache/1.png', '/cache/2.png'])).toEqual(['a.png', 'b.png'])
})

it('历史消息有图片文件名时，只引用一部分也能对应，旧消息仍以附图编号为准', () => {
  expect(splitUserText('只看 [image-2.png]', [], 2, ['image.png', 'image-2.png']).images).toEqual(['image.png', 'image-2.png'])
  const old = appendImageNote('只看 [b.png]', ['a.png', 'b.png'])
  expect(splitUserText(old, [], 2, ['x.png', 'y.png']).images).toEqual(['a.png', 'b.png'])
  expect(stripImageNote(old)).toBe('只看 [b.png]')
  expect(stripImageNote('普通正文')).toBe('普通正文')
})
