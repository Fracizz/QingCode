import { expect, it } from 'vitest'
import { mergeDraftInput } from './attachmentText'

it('恢复失败的草稿时，同名的新附件及其正文标签一起改名', () => {
  const earlier = { name: 'image.png', dataUrl: 'earlier' }
  const previous = { name: 'image-2.png', dataUrl: 'previous' }
  const later = { name: 'image.png', dataUrl: 'later' }
  const another = { name: 'image-2.png', dataUrl: 'another' }

  expect(mergeDraftInput({ text: '原稿 [image.png] [image-2.png]', attachments: [earlier, previous] },
    { text: '新稿 [image.png] [image-2.png]', attachments: [later, another] })).toEqual({
    text: '原稿 [image.png] [image-2.png]\n\n新稿 [image-3.png] [image-2-2.png]',
    attachments: [earlier, previous, { ...later, name: 'image-3.png' }, { ...another, name: 'image-2-2.png' }],
  })
})
