import { describe, expect, it } from 'vitest'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { TerminalDeliveryCheck } from './terminalDelivery'
import { canSendTerminalQueueItem } from './terminalQueue'

const start = { entries: [], after: 'c1', deliveryCheck: true, writable: true, revision: 'r1' } as unknown as TerminalChatReadResult
const page = (patch: Partial<TerminalChatReadResult>) =>
  ({ entries: [], after: 'c2', deliveryCheck: true, writable: false, revision: 'r2', steerId: 'send', ...patch }) as TerminalChatReadResult

function steer(text: string, images: number, digest?: string, enqueue: Partial<TerminalChatReadResult> = {}) {
  const check = new TerminalDeliveryCheck('send', start, text, images, digest, true)
  check.observe(page({ enqueueDigest: 'full', ...enqueue }), 'c1', [], false, 'r1')
  return check.result()
}

describe('带图引导的入队核对', () => {
  it('图片张数与其后的正文都相符才确认入队', () => {
    expect(steer('看这张图', 1, 'text', { enqueueImages: 1, enqueueTextDigest: 'text' })).toBe('queued')
    expect(steer('看这张图', 2, 'text', { enqueueImages: 1, enqueueTextDigest: 'text' })).toBe('mismatch')
    expect(steer('看这张图', 1, 'text', { enqueueImages: 1, enqueueTextDigest: 'other' })).toBe('mismatch')
    // 入队正文不是以图片开头，说明 CLI 没有收到图片。
    expect(steer('看这张图', 1, 'text')).toBe('mismatch')
  })

  it('纯图片引导要求入队正文只有图片占位', () => {
    expect(steer('', 2, undefined, { enqueueImages: 2, enqueueTextDigest: null })).toBe('queued')
    expect(steer('', 2, undefined, { enqueueImages: 2, enqueueTextDigest: 'text' })).toBe('mismatch')
  })

  it('纯文本引导仍按完整入队正文核对', () => {
    expect(steer('补充', 0, 'full')).toBe('queued')
    expect(steer('补充', 0, 'other')).toBe('mismatch')
  })
})

describe('canSendTerminalQueueItem', () => {
  const item = { text: '看这张图', images: ['/tmp/shot.png'] }
  it('旧目标只能插入含图片的消息，新目标也可以引导', () => {
    expect(canSendTerminalQueueItem(item, 'steer')).toBe(false)
    expect(canSendTerminalQueueItem(item, 'insert')).toBe(true)
    expect(canSendTerminalQueueItem(item, 'steer', true)).toBe(true)
    expect(canSendTerminalQueueItem({ text: '', images: ['/tmp/shot.png'] }, 'steer', true)).toBe(true)
    expect(canSendTerminalQueueItem({ text: '/compact', images: ['/tmp/shot.png'] }, 'steer', true)).toBe(false)
  })
})
