import { describe, expect, it } from 'vitest'
import { imagePlaceholder } from '@qn/codex-client'
import { IMAGE_BYTES, MAX_IMAGES } from './composerLogic'
import { mergeSharedDraft, parseSharePayload, parseShareSummaries } from './shareDraft'

const image = { name: 'image-1.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AQ==' }
const id = '12345678-0000-0000-0000-000000000000'

describe('Android 系统分享草稿', () => {
  it('追加两次分享时保留原文字及图片，并分配不同的附件名称', () => {
    const original = `已有草稿 ${imagePlaceholder(image.name)}`
    const first = mergeSharedDraft(original, [image], { text: '第一份链接', images: [image] })!
    const second = mergeSharedDraft(first.text, first.images, { text: '第二份链接', images: [image] })!
    expect(second.text.startsWith(original)).toBe(true)
    expect(second.text.indexOf('第一份链接')).toBeLessThan(second.text.indexOf('第二份链接'))
    expect(new Set(second.images.map(({ name }) => name)).size).toBe(3)
    expect(second.images.every(({ name }) => second.text.includes(imagePlaceholder(name)))).toBe(true)
  })

  it('共享附件超过当前草稿的数量或大小限额时不修改草稿', () => {
    expect(mergeSharedDraft('原稿', Array(MAX_IMAGES).fill(image), { text: '分享', images: [image] })).toBeUndefined()
    const full = { ...image, dataUrl: `data:image/png;base64,${Buffer.alloc(IMAGE_BYTES).toString('base64')}` }
    expect(mergeSharedDraft('原稿', [full], { text: '分享', images: [image] })).toBeUndefined()
  })

  it('丢弃过期项目、错误编号及非图片内容，忽略外部传入的目标字段', () => {
    const expiresAt = Date.now() + 60_000
    const summary = { id, expiresAt, hasText: true, imageCount: 1, issues: [] }
    expect(parseShareSummaries([summary, { ...summary, expiresAt: 0 }, { ...summary, id: '../share' }])).toEqual([summary])
    const payload = { id, expiresAt, text: '文字', images: [image], conversationId: 'external' }
    expect(parseSharePayload(payload, id)).toEqual({ text: '文字', images: [image] })
    expect(parseSharePayload(payload, 'another')).toBeUndefined()
    expect(parseSharePayload({ ...payload, expiresAt: 0 }, id)).toBeUndefined()
    expect(parseSharePayload({ ...payload, images: [{ ...image, dataUrl: 'file:///tmp/a.png' }] }, id)).toBeUndefined()
  })
})
