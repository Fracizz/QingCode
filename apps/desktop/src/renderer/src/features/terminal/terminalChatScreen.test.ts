import { claudePrompt, terminalChatScreen } from '@qn/codex-client'
import { Terminal } from '@xterm/xterm'
import { describe, expect, it } from 'vitest'

const rule = '─'.repeat(28)
let suggestion: string | undefined

async function prompt(text: string, tail = '\x1b[3;3H') {
  const terminal = new Terminal({ cols: 32, rows: 6, allowProposedApi: true })
  try {
    const output = ['❯ 旧消息', rule, '❯\u00a0' + text + '\x1b[0m', rule].join('\r\n') + tail
    await new Promise<void>((resolve) => terminal.write(output, resolve))
    const lines = terminalChatScreen(terminal.buffer.active, terminal.rows)
    expect(lines[0]).toBe('❯ 旧消息')
    suggestion = lines.suggestion
    return claudePrompt(lines)
  } finally {
    terminal.dispose()
  }
}

describe('终端聊天输入区', () => {
  it('行首光标和反色光标后的灰显建议不占用输入框', async () => {
    expect(await prompt('\x1b[2m继续工作')).toBe('')
    expect(suggestion).toBe('继续工作')
    expect(await prompt('\x1b[7m继\x1b[0;2m续工作', '')).toBe('')
    expect(suggestion).toBe('继续工作')
    expect(await prompt('继续工作')).toBe('继续工作')
    expect(suggestion).toBeUndefined()
  })

  it('窄屏折成多行的灰显建议同样不占用输入框，中文折行不加空格', async () => {
    expect(await prompt('\x1b[2m继续\r\n  工作')).toBe('')
    expect(suggestion).toBe('继续工作')
    expect(await prompt('\x1b[7mr\x1b[0;2mun the\r\n  tests', '')).toBe('')
    expect(suggestion).toBe('run the tests')
  })

  it('保留草稿、部分输入、多行草稿以及光标不在行首的文本，审批仍不可写', async () => {
    expect(await prompt('继续工作')).toBe('继续工作')
    expect(await prompt('继续\x1b[2m工作')).toBe('继续工作')
    expect(await prompt('\x1b[2m继续工作', '\x1b[3;11H')).toBe('继续工作')
    expect(await prompt('继续\r\n  工作')).toBe('继续\n  工作')
    expect(await prompt('\x1b[2m继续\x1b[0m\r\n  工作')).toBe('继续\n  工作')
    expect(await prompt('继续\r\n  \x1b[2m工作')).toBe('继续\n  工作')
    expect(await prompt('\x1b[2m继续工作', '\r\n❯ 1. Yes\r\nEnter to confirm\x1b[3;3H')).toBeNull()
  })

  it('分支名占满窄屏上边框时仍能识别输入框，正文里的同形横线不算', () => {
    for (const top of [' 很长的会话标题占满了上边框… ─', '─── 会话标题（分支） ─', rule + ' 标题 ─']) {
      expect(claudePrompt(['❯ 旧消息', rule, '● 回复', top, '❯', rule])).toBe('')
      expect(claudePrompt(['❯ 旧消息', top, '❯ 草稿', rule])).toBe('草稿')
    }
    expect(claudePrompt(['❯ 旧消息', ' 正文 ─', '● 回复', rule])).toBeNull()
  })
})
