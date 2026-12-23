import { expect, it } from 'vitest'
import { inlineAttachmentPaths, mergeDraftInput } from './attachmentText'

it('附件写成带引号的路径引用，补足前后空白，未引用的接在末尾', () => {
  const image = { name: 'image.png', path: 'D:\\my work\\image.png' }
  const mention = '@"D:/my work/image.png"'
  expect(inlineAttachmentPaths('/deploy 10.25 [image.png] 修复', [image])).toBe(`/deploy 10.25 ${mention} 修复`)
  expect(inlineAttachmentPaths('/deploy 看[image.png]和[image.png]', [image])).toBe(`/deploy 看 ${mention} 和 ${mention}`)
  expect(inlineAttachmentPaths('/deploy ', [image, { name: 'b.png', path: '/tmp/b.png' }])).toBe(`/deploy ${mention} @"/tmp/b.png"`)
  expect(inlineAttachmentPaths('/deploy all', [])).toBe('/deploy all')
})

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
