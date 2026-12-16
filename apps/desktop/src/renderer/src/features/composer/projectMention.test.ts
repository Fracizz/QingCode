import { expect, it, vi } from 'vitest'
import { addProjectFileReference, addProjectMention, addProjectTerminalQuote, addTerminalAnnotation, prepareProjectDiffAnnotation, receiveProjectMentions, receiveTerminalProjectInput } from './projectMention'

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

it('差异批注只写入打开时绑定的草稿，输入框重渲染后仍可确认', () => {
  const mention = vi.fn()
  const initial = vi.fn()
  const current = vi.fn()
  const other = vi.fn()
  const code = 'src/demo.ts#L8-L9\ncode'
  const close = receiveProjectMentions('ssh', '/repo', { mention, quote: initial, quoteKey: 'draft:a' })
  try {
    expect(prepareProjectDiffAnnotation('local', '/repo', 'draft:a', code)).toBeNull()
    expect(prepareProjectDiffAnnotation('ssh', '/nested', 'draft:a', code)).toBeNull()
    const submit = prepareProjectDiffAnnotation('ssh', '/repo', 'draft:a', code)!
    const closeOther = receiveProjectMentions('ssh', '/repo', { mention, quote: other, quoteKey: 'draft:b' })
    expect(submit('调整命名')).toBe(false)
    expect(other).not.toHaveBeenCalled()
    closeOther()
    const closeCurrent = receiveProjectMentions('ssh', '/repo', { mention, quote: current, quoteKey: 'draft:a' })
    expect(submit('调整命名')).toBe(true)
    expect(current).toHaveBeenCalledExactlyOnceWith(code, '调整命名', false)
    expect(initial).not.toHaveBeenCalled()
    closeCurrent()
    expect(submit('调整命名')).toBe(false)
  } finally {
    close()
  }
})

it('终端对话最大化时引用填进 Agent 终端，不写进被盖住的主对话草稿', () => {
  const mention = vi.fn()
  const quote = vi.fn()
  const fileReference = vi.fn()
  const fill = vi.fn(() => true)
  let preferred = true
  const closeChat = receiveProjectMentions('ssh', '/work', { mention, quote, quoteKey: 'draft', fileReference })
  const closeTerminal = receiveTerminalProjectInput('ssh', '/work', { preferred: () => preferred, fill })
  try {
    expect(addProjectMention('ssh', '/work', 'my dir/a.ts')).toBe(true)
    expect(addProjectFileReference('ssh', '/work', 'a.ts:3-4')).toBe(true)
    expect(addProjectTerminalQuote('ssh', '/work', '第一行\n\n第二行')).toBe(true)
    expect(prepareProjectDiffAnnotation('ssh', '/work', 'draft', '+ 改动')!('看下这里')).toBe(true)
    expect(fill.mock.calls).toEqual([
      ['@"my dir/a.ts" '], ['a.ts:3-4 '], ['> 第一行\n>\n> 第二行'], ['> + 改动\n\n看下这里'],
    ])
    // 其他项目不受影响。
    expect(addProjectMention('ssh', '/other', 'a.ts')).toBe(false)
    expect(mention).not.toHaveBeenCalled()

    // 终端没有最大化时仍进主对话；主对话没有输入框（只读）时交给终端。
    preferred = false
    expect(addProjectMention('ssh', '/work', 'b.ts')).toBe(true)
    expect(mention).toHaveBeenCalledExactlyOnceWith('b.ts')
    closeChat()
    expect(addProjectMention('ssh', '/work', 'c.ts')).toBe(true)
    expect(fill).toHaveBeenLastCalledWith('@c.ts ')
  } finally {
    closeChat()
    closeTerminal()
  }
  expect(addProjectMention('ssh', '/work', 'a.ts')).toBe(false)
})

it('网页批注只填进当前 Agent 终端，没有终端或终端无法输入时不写主对话', () => {
  const quote = vi.fn()
  const fill = vi.fn(() => true)
  const closeChat = receiveProjectMentions('ssh', '/work', { mention: vi.fn(), quote, quoteKey: 'draft' })
  expect(addTerminalAnnotation('ssh', '/work', '元素：#a', '改大')).toBe(false)
  const closeTerminal = receiveTerminalProjectInput('ssh', '/work', { preferred: () => true, fill })
  try {
    expect(addTerminalAnnotation('ssh', '/work', '元素：#a', '改大')).toBe(true)
    expect(fill).toHaveBeenCalledExactlyOnceWith('> 元素：#a\n\n改大\n\n')
    expect(addTerminalAnnotation('ssh', '/other', '元素：#a', '改大')).toBe(false)
    fill.mockReturnValue(false)
    expect(addTerminalAnnotation('ssh', '/work', '元素：#a', '改大')).toBe(false)
    expect(quote).not.toHaveBeenCalled()
  } finally {
    closeChat()
    closeTerminal()
  }
})
