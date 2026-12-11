import { describe, expect, it } from 'vitest'
import { ClaudeWorkerScreen, claudeWorkerPrompt } from './claudeWorkerInput'

describe('Claude 派发输入', () => {
  it('一帧括号粘贴，按 UTF-8 字节数估算点按回车前的延时', () => {
    const text = '正文'.repeat(150)
    const input = claudeWorkerPrompt(text + '\r\n最后一行\x1b[201~')
    expect(input.guide.toString()).toBe('请按下面粘贴的任务说明执行，这是用户通过 QingCode 派发的任务。')
    expect(input.paste).toEqual(Buffer.from(`\x1b[200~\n${text}\n最后一行[201~\x1b[201~`))
    expect(input.delay).toBe(500 + Math.ceil(input.paste.length / 64))
  })

  it('等待对话框消失及输入区安静后才就绪', () => {
    const screen = new ClaudeWorkerScreen()
    screen.feed('Claude Code\r\n❯ ', 0)
    expect(screen.readiness(299)).toBe('loading')
    expect(screen.readiness(300)).toBe('ready')
    screen.feed('Do you want to run this?\r\n❯ 1. Yes\r\n2. No', 500)
    expect(screen.readiness(1000)).toBe('dialog')
    screen.feed('\x1b[2JClaude Code\r\n❯ ', 1100)
    expect(screen.readiness(1400)).toBe('ready')
  })

  it('只允许原生对话框当前选中的目录级信任，侦测认证及升级提示', () => {
    const local = new ClaudeWorkerScreen()
    local.feed('❯ 1. Yes, I trust this folder\r\n2. No, exit', 0)
    expect(local.readiness(500)).toBe('trust')
    expect(local.mayConfirmTrust()).toBe(true)
    const outside = new ClaudeWorkerScreen()
    outside.feed('Quick safety check: Saying yes trusts that whole repository\r\n❯ No, exit\r\nYes, I trust this folder and its repository', 0)
    expect(outside.readiness(500)).toBe('trust')
    expect(outside.mayConfirmTrust()).toBe(false)
    for (const notice of ['Select login method', 'Please upgrade Claude to continue']) {
      const screen = new ClaudeWorkerScreen()
      screen.feed(notice, 0)
      expect(screen.readiness(500)).toBe('needs_user')
    }
  })
})
