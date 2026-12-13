import { t } from '../../protocol/src/i18n'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import type { TerminalPanel } from './terminalLive'

export type TerminalDecisionView = {
  revision: string
  screenSeq?: number
  kind: 'permission' | 'question' | 'mode'
  title: string
  detail: string
  options: { value: string; label: string; description?: string; checked?: boolean; selected?: boolean; other?: boolean }[]
  singleChoice?: boolean
  multi?: boolean
  custom?: boolean
  previous?: boolean
  next?: boolean
  review?: boolean
  confirm?: string
  cancel?: string
}

// 按原生菜单的编号转发用户点选。标题、问题、命令及持久授权的限定语均保留，不推断或预选答案。
export function terminalDecision(panel: TerminalPanel, page: TerminalChatReadResult): TerminalDecisionView | undefined {
  const kind = panel.kind
  const gate = page.decision
  if (!gate || !page.writable || (kind !== 'question' && kind !== 'permission' && kind !== 'mode')) return
  const base = { revision: page.revision, screenSeq: gate.seq, kind, cancel: t('取消') } as const
  const rows = panel.text.split('\n').map((row) => row.trimEnd()).filter(Boolean)
  if (kind === 'mode' && gate.kind === 'mode') {
    return { ...base, title: t('权限设置'), detail: panel.text, options: [
      { value: 'stay', label: t('保留自动模式，逐次审批') },
      { value: 'leave', label: t('停止本轮并切换到自动接受编辑') },
    ] }
  }
  if (kind === 'permission' && gate.kind === 'binary') {
    const start = rows.lastIndexOf('Do you want to proceed?')
    const no = /^❯\s+No$/u.test(rows[start + 1] ?? '')
    if (start < 1 || (!no && !/^❯\s+Yes$/u.test(rows[start + 2] ?? ''))) return
    return { ...base, title: t('等待审批'), detail: rows.slice(0, start + 1).join('\n'), options: [
      { value: 'no', label: t('拒绝'), selected: no }, { value: 'yes', label: t('允许本次操作'), selected: !no },
    ], confirm: no ? t('确认拒绝') : t('确认允许本次操作') }
  }
  if (gate.kind !== kind || kind === 'mode') return
  const ask = kind === 'question'
  const first = rows[0]?.trim() ?? ''
  if (ask && !/^Ask(?:\s|$)/u.test(first)) return
  const footer = rows.findLastIndex((line) => /(?:enter to (?:select|confirm|submit)|space to toggle|tab to amend|esc to cancel)/iu.test(line))
  if (footer < 1) return
  let end = footer
  while (end > 0 && /(?: ·| · esc| · esc to|ctrl\+g to edit in Vim)$/iu.test(rows[end - 1]!)) end--
  const hints = rows.slice(end).join(' ').replace(/\s+/gu, ' ')
  if (!/esc to cancel$/iu.test(hints)) return
  const menu = rows.slice(0, end)
  const start = menu.findLastIndex((row) => /^\s*(?:❯\s*)?1\.\s+/u.test(row))
  if (start < 1 || (!ask && !/Do you want to [^?]*\?$/iu.test(menu.slice(0, start).join(' ').trim()))) return
  const options: TerminalDecisionView['options'] = []
  let submitRow = ''
  for (const row of menu.slice(start)) {
    const match = /^\s*(❯)?\s*([1-9])\.\s+(?:\[([ ✔✓x])\]\s+)?(.+)$/u.exec(row)
    if (match) {
      if (Number(match[2]) !== options.length + 1 || submitRow) return
      options.push({ value: match[2]!, label: match[4]!, selected: !!match[1],
        ...(match[3] ? { checked: match[3] !== ' ' } : {}) })
    } else if (ask && /^\s*(?:❯\s*)?(?:Next|Submit)$/u.test(row)) {
      submitRow = row.trim()
    } else {
      const item = options.at(-1)
      if (!item || !/^\s{3,}\S/u.test(row) || row.includes('❯') || submitRow) return
      item.description = [item.description, row.trim()].filter(Boolean).join(' ')
    }
  }
  const focusSubmit = submitRow.startsWith('❯')
  const selected = options.filter((item) => item.selected)
  if (options.length < 2 || selected.length !== (focusSubmit ? 0 : 1)) return
  const tabs = /\sSubmit$/u.test(first)
  const title = ask ? first.replace(/^Ask\s*·?\s*/u, '').replace(/\s+Submit$/u, '').replace(/\s{2,}/gu, ' · ') || t('等待回答') : t('等待审批')
  const detail = menu.slice(ask ? 1 : 0, start).filter((row) => !/^╌+$/u.test(row)).join('\n').trim()
  if (!detail) return
  if (!ask) {
    if (options[0]?.label !== 'Yes' || !/^No\b/u.test(options.at(-1)!.label) || options.some((o) => o.checked != null)) return
    options[0]!.label = t('允许本次操作')
    if (options.at(-1)!.label === 'No') options.at(-1)!.label = t('拒绝')
    return { ...base, title, detail, options }
  }
  if (tabs && options.length === 2 && options[0]!.label === 'Submit answers' && options[1]!.label === 'Cancel') {
    return { ...base, title, detail, previous: true, cancel: undefined, options: [
      { value: '1', label: t('提交回答') }, { value: '2', label: t('取消') },
    ] }
  }
  if (/enter to submit/iu.test(hints)) {
    if (selected[0] !== options.at(-1) || selected[0]?.label !== 'Type something else') return
    return { ...base, title, detail, options: [], custom: true }
  }
  const multi = options.some((option) => option.checked != null)
  if (multi && !options.every((option) => option.checked != null)) return
  if (multi && /enter to confirm · ctrl\+g to edit in Vim/iu.test(hints)) {
    if (selected[0] !== options.at(-1) || selected[0]?.label !== 'Type something else') return
    return { ...base, title, detail, options: [{ value: 'up', label: t('返回选项') }], custom: true, multi }
  }
  if (!multi && !/enter to select/iu.test(hints)) return
  if (multi && !(focusSubmit ? /enter to confirm/iu : /space to toggle/iu).test(hints)) return
  for (const option of options) {
    if (option.description === option.label) delete option.description
  }
  const last = options.at(-1)!
  if (last.label === 'Type something else') {
    last.label = t('自定义回答')
    last.other = true
    // 多选中数字只会勾选占位符。移动到自定义行后由 CLI 切换到文本输入。
    if (multi) {
      if (last.selected) return
      last.value = focusSubmit ? 'up' : 'focusOther:' + (options.length - Number(selected[0]!.value))
    }
  }
  return { ...base, title, detail, options, singleChoice: !multi, multi, previous: tabs || focusSubmit,
    next: multi && !focusSubmit && tabs, review: multi && !tabs && !focusSubmit,
    confirm: focusSubmit ? t('提交回答') : multi && !tabs ? t('核对选择') : undefined }
}

export function decisionValueAllowed(view: TerminalDecisionView, value: string): boolean {
  if (value === 'confirm') return !!view.confirm
  if (value === 'cancel') return !!view.cancel
  if (value === 'next') return !!view.next
  if (value === 'previous') return !!view.previous
  if (value.startsWith('text:')) return !!view.custom && !!value.slice(5).trim()
  return view.options.some((o) => o.value === value)
}

// 自定义回答先粘贴，只有同一问题的最后一项完整回显了用户正文才允许提交。
export function customAnswerEcho(before: string, after: string, body: string): boolean {
  const marker = /❯\s*[1-9]\.\s+(\[ \]\s+)?Type something else\s+(?:(?:Next|Submit)\s+)?(?=enter to (?:submit|confirm))/iu.exec(before)
  if (!marker || !after.startsWith(before.slice(0, marker.index))) return false
  const prefix = marker[0].split('Type something else')[0]!.replace('[ ]', '[✔]')
  const rows = after.slice(marker.index).replace(/^([❯\s\d.]+)\[[✓x]\]/u, '$1[✔]')
  if (!rows.startsWith(prefix)) return false
  const footer = rows.lastIndexOf(marker[1] ? '\n  enter to confirm' : '\n  enter to submit')
  if (footer < 0 || !/esc to cancel$/iu.test(rows.slice(footer).replace(/\s+/gu, ' '))) return false
  let visible = rows.slice(prefix.length, footer).trimEnd()
  if (marker[1]) visible = visible.replace(/\n +(?:Next|Submit)$/u, '').trimEnd()
  return visible.replace(/\n +/gu, '') === body
}
