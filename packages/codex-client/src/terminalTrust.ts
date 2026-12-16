// Claude CLI 的目录信任确认：未信任的项目启动时、或 `/cd` 切到新目录时，CLI 先停在信任菜单，
// 会话不会确认、输入框也不出现。聊天据此结束「新建等待中」，提示用户到终端选择，而不是等满启动宽限。

/** 菜单里的固定措辞，去掉空白并转小写后比较：TUI 重绘会把空格换成光标移动。 */
const TRUST_MARKERS = [
  // 启动：Quick safety check: Is this a project you created or one you trust?
  'isthisaprojectyoucreatedoroneyoutrust',
  // `/cd`：This session hasn't worked here before. Is this a directory you created or one you trust?
  'isthisadirectoryyoucreatedoroneyoutrust',
  // 选项：Yes, I trust this folder / 旧版 Do you trust the files in this folder?
  'itrustthisfolder',
  'doyoutrustthefilesinthisfolder',
]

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
  return TRUST_MARKERS.some((marker) => text.includes(marker))
}
