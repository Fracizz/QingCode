import { expect, it, vi } from 'vitest'
import { addProjectFileReference, addProjectMention, addProjectTerminalQuote, receiveProjectMentions } from './projectMention'

it('只向同一目标、同一项目的活动输入框添加路径', () => {
  const receive = vi.fn()
  const close = receiveProjectMentions('ssh', '/work', { mention: receive })
  try {
    expect(addProjectMention('local', '/work', 'a.ts')).toBe(false)
    expect(addProjectMention('ssh', '/other', 'a.ts')).toBe(false)
    expect(addProjectMention('ssh', '/work', '')).toBe(false)
    expect(addProjectMention('ssh', '/work', 'a.ts')).toBe(true)
    expect(receive.mock.calls).toEqual([['a.ts']])
  } finally {
    close()
  }
  expect(addProjectMention('ssh', '/work', 'a.ts')).toBe(false)
})

it('识别旧版 SSH 项目的盘符路径，并继续隔离不同目标和项目', () => {
  const receive = vi.fn()
  const close = receiveProjectMentions('ssh', '/D:/Work/Repo', { mention: receive })
  try {
    expect(addProjectMention('other', 'd:\\work\\repo', 'src/a b.ts')).toBe(false)
    expect(addProjectMention('ssh', 'd:\\work\\repo2', 'src/a b.ts')).toBe(false)
    expect(addProjectMention('ssh', 'd:\\work\\repo', 'src/a b.ts')).toBe(true)
    expect(receive.mock.calls).toEqual([['src/a b.ts']])
  } finally {
    close()
  }
})
it('终端选区只交给相同目标和项目的对话草稿', () => {
  const receive = vi.fn()
  const quote = vi.fn()
  const close = receiveProjectMentions('ssh', 'D:\\Work\\repo', { mention: receive, quote })
  try {
    expect(addProjectTerminalQuote('local', 'D:\\Work\\repo', 'error')).toBe(false)
    expect(addProjectTerminalQuote('ssh', 'D:\\Work\\other', 'error')).toBe(false)
    expect(addProjectTerminalQuote('ssh', 'D:\\Work\\repo', '  ')).toBe(false)
    expect(addProjectTerminalQuote('ssh', '/D:/Work/repo', 'error\nstack')).toBe(true)
    expect(quote).toHaveBeenCalledExactlyOnceWith('error\nstack')
    expect(receive).not.toHaveBeenCalled()
  } finally {
    close()
  }
})

it('行引用只发送给同一个项目，路径和行范围原样交给对话', () => {
  const mention = vi.fn()
  const fileReference = vi.fn()
  const close = receiveProjectMentions('ssh', 'D:\\Work\\repo', { mention, fileReference })
  const reference = 'src/my notes.md#L12-L20'
  try {
    expect(addProjectFileReference('local', '/D:/Work/repo', reference)).toBe(false)
    expect(addProjectFileReference('ssh', '/D:/Work/other', reference)).toBe(false)
    expect(addProjectFileReference('ssh', '/D:/Work/repo', reference)).toBe(true)
    expect(fileReference).toHaveBeenCalledExactlyOnceWith(reference)
    expect(mention).not.toHaveBeenCalled()
  } finally {
    close()
  }
  expect(addProjectFileReference('ssh', '/D:/Work/repo', reference)).toBe(false)
})
