import { detectClaudeDialog } from './agentInference'
import { hasRoamingInputPrompt, isTrustPrompt, needsUser, terminalPlainText } from './prewarm'

// i18n-ignore: 发给模型的引导语
const GUIDE = '请按下面粘贴的任务说明执行，这是用户通过 QingCode 派发的任务。'
const SCREEN_TAIL = 16_384

export class ClaudeWorkerScreen {
  private tail = ''
  private sawPrompt = false
  private trust = false
  private folderTrustSelected = false
  private dialog = false
  private requiresUser = false
  private lastOutput = 0
  revision = 0

  feed(text: string, now: number): void {
    // 全屏清除后，旧的信任提示和对话框已不在屏幕上。
    const clear = text.lastIndexOf('\x1b[2J')
    this.tail = (clear >= 0 ? text.slice(clear + 4) : this.tail + text).slice(-SCREEN_TAIL)
    const plain = terminalPlainText(this.tail)
    const compact = plain.replace(/\s+/g, '').toLowerCase()
    const trust = isTrustPrompt(plain) || compact.includes('quicksafetycheck:')
    const repoTrust = compact.includes('wholerepository') || compact.includes('anditsrepository')
    // 新版 CLI 有时默认选中 No，或把信任扩大到源仓库。只确认已经选中的目录级 Yes。
    const selected = compact.slice(Math.max(0, compact.lastIndexOf('❯')))
    if (trust) this.folderTrustSelected = !repoTrust && /^❯(?:1\.)?yes[,，]?itrust/u.test(selected)
    const bottom = plain.slice(-2000)
    const dialog = detectClaudeDialog(bottom) !== null || /enter to (?:select|confirm)|esc to cancel/i.test(bottom)
    const lastPrompt = /❯[\p{Zs}\t]*(?:[\r\n]|$)/u
    const freshPrompt = lastPrompt.test(terminalPlainText(text))
    const loginOrUpgrade = !this.sawPrompt && (needsUser(plain) ||
      /(?:please|must) (?:update|upgrade) claude|newer version of claude|update required/i.test(plain))
    this.sawPrompt ||= hasRoamingInputPrompt(plain) && !trust
    if (clear >= 0 || freshPrompt) {
      this.trust = false
      this.dialog = false
      this.requiresUser = false
      if (freshPrompt && this.sawPrompt) this.tail = text.slice(-SCREEN_TAIL)
    }
    this.trust ||= trust && !freshPrompt
    this.dialog ||= dialog && !freshPrompt
    this.requiresUser ||= loginOrUpgrade
    this.lastOutput = now
    this.revision++
  }

  mayConfirmTrust(): boolean { return this.trust && this.folderTrustSelected }

  get acceptsInput(): boolean { return this.sawPrompt && !this.trust && !this.requiresUser && !this.dialog }

  readiness(now: number): 'trust' | 'needs_user' | 'dialog' | 'ready' | 'loading' {
    if (this.trust && now - this.lastOutput >= 300) return 'trust'
    if (this.trust) return 'loading'
    if (this.requiresUser) return 'needs_user'
    if (this.dialog) return 'dialog'
    return this.acceptsInput && now - this.lastOutput >= 300 ? 'ready' : 'loading'
  }
}

export function claudeWorkerPrompt(prompt: string): { guide: Buffer; paste: Buffer; delay: number } {
  // 输入来自任务正文。保留换行和制表符，避免正文中的控制字节变成终端按键。
  const body = prompt.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  const paste = Buffer.from(`\x1b[200~\n${body}\x1b[201~`)
  return { guide: Buffer.from(GUIDE), paste, delay: 500 + Math.ceil(paste.byteLength / 64) }
}
