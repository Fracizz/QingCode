import { composeAttachmentText, safeUploadName } from '@qn/codex-client'
import { expect, it } from 'vitest'
import { addTerminalUploads, queuedTerminalDraft, terminalUploadNames } from './terminalChatDraft'

const long = '/work/.qingcode/terminal-paste/1/Screenshot_2026-12-15-19.jpg'

it('上传的图片在光标处插入文件名标签，同名图片另行编号', () => {
  const first = addTerminalUploads({ text: '看这里 再说明', images: [] }, [], [{ path: '/a/shot.png' }],
    { value: '看这里 再说明', start: 4, end: 4 })
  expect(first.draft.text).toBe('看这里 [shot.png] 再说明')
  expect(first.draft.text.slice(0, first.caret)).toBe('看这里 [shot.png] ')
  // 上传期间正文已变化时旧光标失效，加在末尾。
  const second = addTerminalUploads(first.draft, [], [{ path: '/b/shot.png' }], { value: '旧正文', start: 0, end: 0 })
  expect(second.draft.text).toBe('看这里 [shot.png] 再说明 [shot-2.png]')
  expect(second.draft.images).toEqual([{ path: '/a/shot.png', name: 'shot.png' }, { path: '/b/shot.png', name: 'shot-2.png' }])
})

it('长文件名在输入框缩短，发送时还原，从队列取回后仍可编辑', () => {
  const { draft } = addTerminalUploads({ text: '看图', images: [] }, [], [{ path: long }])
  expect(draft.text).toContain('…')
  const sent = composeAttachmentText(draft.text, draft.images)
  expect(sent).toBe('看图 [Screenshot_2026-12-15-19.jpg]')
  expect(queuedTerminalDraft({ text: sent, images: [long] })).toEqual(draft)
})

it('上传前按正文标签取名，保存后文件名与标签一致', () => {
  const name = terminalUploadNames({ text: '看 [shot.png]', images: [{ path: long, name: 'Screenshot_2026-12-15-19.jpg' }] })
  const names = ['shot.png', 'Screenshot_2026-12-15-19-42-01-7.jpg', 'Screenshot_2026-12-15-19-43-01-7.jpg'].map(name)
  expect(names).toEqual(['shot-2.png', 'Screenshot_2026-12-15-19-2.jpg', 'Screenshot_2026-12-15-19-3.jpg'])
  expect(names.map(safeUploadName)).toEqual(names)
})
