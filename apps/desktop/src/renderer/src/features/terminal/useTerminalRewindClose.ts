import { closeTerminalRewind } from '@qn/codex-client'
import { useEffect } from 'react'

// 手机离开终端页会卸载界面，回来后仍要收回本端打开过的菜单。只记本端展开过的终端，不关闭其他端正在使用的菜单。
const opened = new Set<string>()

/**
 * 从聊天临时展开终端（inPlace）后又回到仅显示聊天（chatOnly），说明用户放弃了没做完的回退，收回原生菜单，
 * 否则 CLI 停在菜单里，聊天无法继续发送。两端共用。
 */
export function useTerminalRewindClose({ terminal, inPlace, chatOnly, screen, pressEscape }: {
  terminal: string
  inPlace: boolean
  /** 只显示聊天，且终端已接回、可写。 */
  chatOnly: boolean
  screen: () => string[] | null
  pressEscape: () => void
}) {
  useEffect(() => {
    if (inPlace) opened.add(terminal)
  }, [inPlace, terminal])
  useEffect(() => {
    if (!chatOnly || !opened.has(terminal)) return
    let cancelled = false
    void closeTerminalRewind(screen, pressEscape, () => cancelled).then((settled) => {
      if (settled) opened.delete(terminal)
    })
    return () => { cancelled = true }
  }, [chatOnly, terminal, screen, pressEscape])
}
