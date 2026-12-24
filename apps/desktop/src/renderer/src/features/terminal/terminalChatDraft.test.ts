import { expect, it } from 'vitest'
import { awaitsTerminalAutoSend, finishTerminalAutoSend, removeChatAttachments, requestTerminalAutoSend, restoredTerminalDraft, terminalChatMessage, type TerminalChatAttachment } from './terminalChatDraft'

const image: TerminalChatAttachment = {
  id: '1', kind: 'image', name: 'image.png', size: 1, dataUrl: 'data:image/png;base64,cA==', targetPath: '/tmp/image.png',
}
const file: TerminalChatAttachment = {
  id: '2', kind: 'file', name: 'notes.txt', size: 1, localPath: '', status: 'ready', targetPath: 'D:\\my work\\notes.txt',
}

it('按正文位置引用目标机文件，纯图片只粘贴一次，未上传完不构造消息', () => {
  expect(terminalChatMessage('对照 [notes.txt] 修改', [file])).toEqual({ text: '对照 @"D:/my work/notes.txt" 修改', images: [] })
  expect(terminalChatMessage('[image.png]', [image])).toEqual({ text: '', images: ['/tmp/image.png'] })
  expect(terminalChatMessage('[notes.txt]', [{ ...file, targetPath: null, status: 'uploading' }])).toBeNull()
})

it('多张图片按正文引用顺序粘贴，正文不追加附图编号', () => {
  const second = { ...image, id: '3', name: 'image-2.png', targetPath: '/tmp/image-2.png' }
  expect(terminalChatMessage('先看 [image-2.png] 再看 [image.png]', [image, second]))
    .toEqual({ text: '先看 [image-2.png] 再看 [image.png]', images: ['/tmp/image-2.png', '/tmp/image.png'] })
  expect(terminalChatMessage('只看 [image-2.png]', [image, second]))
    .toEqual({ text: '只看 [image-2.png]', images: ['/tmp/image.png', '/tmp/image-2.png'] })
})

it('技能带图片时写成路径引用，/技能名 保持在开头，其他正文仍单独贴图', () => {
  const skills = [{ name: 'agent-cli-x', description: '', scope: 'user' as const }]
  expect(terminalChatMessage('/agent-cli-x 10.25 [image.png] fix [notes.txt]', [image, file], skills))
    .toEqual({ text: '/agent-cli-x 10.25 @"/tmp/image.png" fix @"D:/my work/notes.txt"', images: [] })
  expect(terminalChatMessage('/unknown [image.png]', [image], skills)).toEqual({ text: '/unknown [image.png]', images: ['/tmp/image.png'] })
  expect(terminalChatMessage('用 /agent-cli-x 看 [image.png]', [image], skills)!.images).toEqual(['/tmp/image.png'])
})

it('旧请求结束时保留新加的同名附件与继续输入的文字', () => {
  const replacement = { ...image, id: '3' }
  const next = removeChatAttachments({ text: '[image.png] [notes.txt] 继续', attachments: [replacement, file] }, [image, file])
  expect(next).toEqual({ text: '[image.png] 继续', attachments: [replacement] })
})

it('等待自动发送的草稿只认填入时的内容，改动或发出后不再代发', () => {
  const message = { text: '看这张图', files: [{ name: 'shot.png', path: '/tmp/shot.png' }] }
  const draft = restoredTerminalDraft(message)
  expect(awaitsTerminalAutoSend('a', draft)).toBe(false)
  requestTerminalAutoSend('a', message)
  expect(awaitsTerminalAutoSend('b', draft)).toBe(false)
  expect(awaitsTerminalAutoSend('a', draft)).toBe(true)
  finishTerminalAutoSend('a')
  expect(awaitsTerminalAutoSend('a', draft)).toBe(false)

  for (const changed of [{ ...draft, text: '改过' }, { ...draft, attachments: [] }, { ...draft, attachments: [...draft.attachments, { ...file, targetPath: null }] }]) {
    requestTerminalAutoSend('a', message)
    expect(awaitsTerminalAutoSend('a', changed)).toBe(false)
    // 改回原样也不恢复代发。
    expect(awaitsTerminalAutoSend('a', draft)).toBe(false)
  }
})
