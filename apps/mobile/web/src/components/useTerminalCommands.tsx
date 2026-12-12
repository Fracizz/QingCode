import { skillBadgeLabel, t, terminalCommandOptions, type TerminalChatState } from '@qn/codex-client'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

type Option = { name: string; description: string; badge: string; argumentHint?: string }

export function useTerminalCommands(text: string, enabled: boolean, state: TerminalChatState | null, fill: (value: string) => void) {
  const list = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const query = text.trimStart().slice(1).toLowerCase()
  const options: Option[] = []
  if (enabled && !/\s/u.test(query)) {
    const matches = (item: Pick<Option, 'name' | 'description'>) =>
      item.name.toLowerCase().includes(query) || item.description.toLowerCase().includes(query)
    for (const item of terminalCommandOptions(state)) {
      if (matches(item)) options.push({ ...item, badge: t('Agent内置') })
    }
    for (const item of state?.skills ?? []) {
      if (matches(item)) options.push({ ...item, badge: skillBadgeLabel(item.scope) })
    }
    // 输入完整名称时优先选中同名项，避免短名称被前面的描述匹配盖住。
    const exact = options.findIndex((item) => item.name.toLowerCase() === query)
    if (exact > 0) options.unshift(...options.splice(exact, 1))
  }

  const index = active < options.length ? active : 0
  const open = !dismissed && options.length > 0
  useEffect(() => { setActive(0); setDismissed(false) }, [text])
  useEffect(() => {
    if (open) list.current?.children[index]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, index, text])

  function choose(item = options[index]) {
    if (!open || !item) return false
    fill('/' + item.name + ' ')
    return true
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    if (event.key === 'Escape') setDismissed(true)
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      setActive((index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      if (!event.repeat) choose()
    } else return false
    event.preventDefault()
    return true
  }

  const menu = open && (
    <div ref={list} role="group" aria-label={t('对话命令')} className="qn-popover mb-1 max-h-[min(14rem,28dvh)] overflow-y-auto">
      {options.map((item, i) => (
        <button key={item.name} type="button" className="qn-row qn-popover-row qn-slash-row" aria-label={'/' + item.name}
          aria-current={index === i || undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(item)}>
          <span className="min-w-0 flex-1">
            <span className="block truncate">/{item.name}
              {item.argumentHint && <span className="ml-1.5 text-xs text-qn-muted">{item.argumentHint}</span>}
            </span>
            <span className="block truncate text-xs text-qn-muted">{item.description}</span>
          </span>
          <span className="shrink-0 rounded-full bg-qn-text/10 px-2 text-xs leading-5 text-qn-text">{item.badge}</span>
        </button>
      ))}
    </div>
  )
  return { menu, onKeyDown, choose, hasMatches: options.length > 0 }
}
