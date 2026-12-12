import { expect, it } from 'vitest'
import { removeChatAttachments, terminalChatMessage, type TerminalChatAttachment } from './terminalChatDraft'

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

it('旧请求结束时保留新加的同名附件与继续输入的文字', () => {
  const replacement = { ...image, id: '3' }
  const next = removeChatAttachments({ text: '[image.png] [notes.txt] 继续', attachments: [replacement, file] }, [image, file])
  expect(next).toEqual({ text: '[image.png] 继续', attachments: [replacement] })
})
