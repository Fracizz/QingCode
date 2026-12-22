import { claudeTrustCursor } from '../../protocol/src/terminalChat'

// Claude CLI 的目录信任确认：未信任的项目启动时、或 `/cd` 切到新目录时，CLI 先停在信任菜单，
// 会话不会确认、输入框也不出现。聊天据此结束「新建等待中」，显示信任卡片或提示用户到终端选择，而不是等满启动宽限。

/** 菜单里的固定措辞，去掉空白并转小写后比较：TUI 重绘会把空格换成光标移动。 */
const TRUST_MARKERS = [
  // 启动：Quick safety check: Is this a project you created or one you trust?
  'isthisaprojectyoucreatedoroneyoutrust',
  // `/cd`：This session hasn't worked here before. Is this a directory you created or one you trust?
  'isthisadirectoryyoucreatedoroneyoutrust',
  // 选项：Yes, I trust this folder / 2.1.354 起在 Git 仓库里为 Yes, I trust this repository
  // 旧版：Do you trust the files in this folder?
  'itrustthisfolder',
  'itrustthisrepository',
  'doyoutrustthefilesinthisfolder',
]

// Claude Code didn't start because this folder isn't trusted.
const DECLINED_MARKER = "didn'tstartbecausethisfolderisn'ttrusted"

/** 首次使用完全访问时 CLI 自己的风险确认：WARNING: … Bypass Permissions mode / Yes, I accept。 */
export function claudeBypassPrompt(lines: readonly string[] | null): boolean {
  if (!lines?.length) return false
  const text = lines.slice(-30).join('').replace(/\s+/g, '').toLowerCase()
  return text.includes('bypasspermissionsmode') && text.includes('yes,iaccept')
}

/** 终端画面是否停在 Claude 的目录信任菜单。只看画面底部，聊天历史里的同名文字早已滚出。 */
export function claudeTrustPrompt(lines: readonly string[] | null): boolean {
  if (!lines?.length) return false
  const text = lines.slice(-30).join('').replace(/\s+/g, '').toLowerCase()
  const asked = Math.max(...TRUST_MARKERS.map((marker) => text.lastIndexOf(marker)))
  return asked >= 0 && asked > text.lastIndexOf(DECLINED_MARKER)
}

/** 用户选了不信任，CLI 已退出，原菜单仍留在屏幕上。之后重新运行又弹出菜单时不算。 */
export function claudeTrustDeclined(lines: readonly string[] | null): boolean {
  if (!lines?.length || claudeTrustPrompt(lines)) return false
  return lines.slice(-30).join('').replace(/\s+/g, '').toLowerCase().includes(DECLINED_MARKER)
}

export type ClaudeTrustMenu = {
  /** 仓库内启动时信任的是整个仓库，工作树对应主仓库的路径。 */
  repository: boolean
  /** CLI 列出的路径，以及仓库路径与启动目录不同时的「Opened from」。窄屏折行原样保留，不猜测断点处的空格。 */
  location: string
  /** CLI 附带的其他说明，保留原文。 */
  note: string
  cursor: 'no' | 'yes'
}

/** 逐字核对整张信任菜单。正文里认不出的内容留在 location 或 note 里原样显示，不丢弃。 */
export function claudeTrustMenu(text: string): ClaudeTrustMenu | undefined {
  const cursor = claudeTrustCursor(text)
  const rows = text.split('\n').map((row) => row.trim()).filter(Boolean)
  const title = /^Trust this (folder|repository)\?$/u.exec(rows[0] ?? '')
  const options = rows.findIndex((row) => /^(?:❯\s*)?No, exit$/u.test(row))
  const risk = rows.findIndex((row) => row.startsWith('Files here can run code'))
  if (!cursor || !title || risk < 2 || options <= risk) return
  const body = /^Files here can run code without asking\.(.*)$/u.exec(rows.slice(risk, options).join(' '))
  if (!body) return
  return { repository: title[1] === 'repository', location: rows.slice(1, risk).join('\n'),
    note: body[1]!.replace(/\s*Learn more$/u, '').trim(), cursor }
}

/** 移动光标后仍是同一张菜单，且光标已在「Yes」上。 */
export function claudeTrustMoved(before: string, after: string): boolean {
  const body = (text: string) => text.replace(/[\s❯]+/gu, '')
  return claudeTrustMenu(after)?.cursor === 'yes' && body(before) === body(after)
}
