import { describe, expect, it } from 'vitest'
import { isImageOnlyTitle, withoutLeadingImages } from './imageTitle'

describe('withoutLeadingImages', () => {
  it.each([
    ['[image.png] 这是啥？', '这是啥？'],
    ['[Image #2] [Image #3]fix', 'fix'],
    ['[Image: source: C:\\tmp\\1.png]\n[截图…01.JPG] 对齐', '对齐'],
    ['fix [Image #1]', 'fix [Image #1]'],
    ['[设计图.png](/a.png) 说明', '[设计图.png](/a.png) 说明'],
    ['[TODO] 整理', '[TODO] 整理'],
    ['[image.png]', '[image.png]'],
  ])('%s', (text, expected) => expect(withoutLeadingImages(text)).toBe(expected))
})

describe('isImageOnlyTitle', () => {
  it.each(['Image', 'image.png', 'Image attachment', 'Image attachments', 'Image #1 attachment', 'Image #1 and #2', '[Image #1]', '[image.png]', '图片附件'])(
    '%s 没有内容', (text) => expect(isImageOnlyTitle(text)).toBe(true))
  it.each(['', 'Image.png fix', 'Image #1 效果', 'Image #1 and #2 fixes', '图片内容识别', 'Images API', '[image.png] 对齐'])(
    '%s 保留', (text) => expect(isImageOnlyTitle(text)).toBe(false))
})
