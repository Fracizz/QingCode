import { t } from '../../protocol/src/i18n'
import { claudeResumeMenu, claudeSwitchMenu, type TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { normalizeTerminalPrompt, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { effortLabel } from './modelText'
import { matchesPromptBody, panelIdentity, type TerminalPanel } from './terminalLive'
import { claudeTrustMenu } from './terminalTrust'

export type TerminalDecisionView = {
  /** 界面用的卡片标识。同一张面板只是输入版本变化时沿用，草稿、展开状态和滚动位置不丢。 */
  id?: string
  revision: string
  screenSeq?: number
  /** plan 为计划审批，menu 为 CLI 自行弹出的选择菜单。 */
  kind: 'permission' | 'question' | 'mode' | 'plan' | 'menu'
  title: string
  detail: string
  /** Claude CLI 自己的目录信任。未在 QingCode 信任的项目不提供卡片，由界面判断。 */
  trust?: true
  /** 审批顶部被终端裁掉，且会话记录里还没有对应的完整命令。 */
  partial?: boolean
  options: { value: string; label: string; description?: string; checked?: boolean; selected?: boolean; other?: boolean }[]
  singleChoice?: boolean
  multi?: boolean
  custom?: boolean
  customText?: string
  backToOptions?: boolean
  previous?: boolean
  next?: boolean
  review?: boolean
  confirm?: string
  cancel?: string
}

/** 同一张卡片的稳定标识，换题、换面板时才变化。 */
export function terminalDecisionId({ id, revision, screenSeq }: Pick<TerminalDecisionView, 'id' | 'revision' | 'screenSeq'>): string {
  return id ?? `${revision}:${screenSeq}`
}

const customPlaceholder = 'Type something else'

function questionEditor(rows: string[]) {
  // Windows 使用 Notepad，其他系统可使用 Vim 或配置的编辑器。窄屏会把同一条底栏折成多行。
  for (let footer = Math.max(1, rows.length - 6); footer < rows.length; footer++) {
    const hints = rows.slice(footer).join(' ').trim().replace(/\s+/gu, ' ')
    const match = /^(?:(↑\/↓ to navigate) · )?enter to (submit|confirm)( · ctrl\+g to edit in [^·]+)? · esc to cancel$/iu.exec(hints)
    if (!match) continue
    const multi = match[2]!.toLowerCase() === 'confirm'
    if (!multi || match[3]) return { footer, multi, navigable: !!match[1] }
  }
}

function questionInput(rows: string[], editor: NonNullable<ReturnType<typeof questionEditor>>) {
  const option = rows.findLastIndex((row, index) => index < editor.footer && /^\s*❯\s*[1-9]\.\s/u.test(row))
  const match = /^(\s*❯\s*[1-9]\.\s+)(?:\[([ ✔✓x])\]\s+)?(\S.*)$/u.exec(rows[option] ?? '')
  if (!match || (match[2] != null) !== editor.multi) return
  const last = rows[editor.footer - 1]!
  const navigation = editor.multi && /^\s+(?:Next|Submit)$/u.test(last) ? last : ''
  const continuation = rows.slice(option + 1, editor.footer - Number(!!navigation))
  if (continuation.some((row) => !/^\s{3,}\S/u.test(row) || /^\s*(?:❯|[1-9]\.\s)/u.test(row))) return
  return { question: [...rows.slice(0, option), match[1]].join('\n'), checked: !!match[2]?.trim(), navigation,
    text: [match[3]!, ...continuation.map((row) => '  ' + row.trimStart())].join('\n') }
}

// 续接较久、较长的会话时由 CLI 弹出。文案已逐字核对，译成界面语言不改变选项含义。Esc 的结果没有文档说明，不提供取消。
function resumeDecision(panel: TerminalPanel, page: TerminalChatReadResult): TerminalDecisionView | undefined {
  const menu = claudeResumeMenu(panel.text)
  if (!menu || page.decision?.kind !== 'menu') return
  return { revision: page.revision, screenSeq: page.decision.seq, kind: 'menu', title: t('选择恢复方式'),
    detail: t('距上次活动 {age}，对话约 {tokens} tokens。', menu), options: [
      { value: '1', label: t('从摘要恢复'), description: t('以摘要代替完整历史继续，占用额度较少。Claude 推荐此项。') },
      { value: '2', label: t('恢复完整对话'), description: t('重新读取全部历史，占用额度较多。') },
      { value: '3', label: t('不再询问'), description: t('由 Claude CLI 保存，以后恢复对话时不再显示此选择。') },
    ] }
}

// 切换模型或思考强度会让缓存的历史失效时由 CLI 弹出。聊天发起的切换由命令面板接着确认，这里处理终端里发起或命令面板已失效的情况。
function switchDecision(panel: TerminalPanel, page: TerminalChatReadResult): TerminalDecisionView | undefined {
  const menu = page.decision?.kind === 'menu' ? claudeSwitchMenu(panel.text) : undefined
  if (!menu) return
  return { revision: page.revision, screenSeq: page.decision!.seq, kind: 'menu',
    title: menu.setting === 'model' ? t('切换到模型 {model}？', { model: menu.target })
      : t('将思考强度切换为「{effort}」？', { effort: effortLabel(menu.target) }),
    detail: t('切换后需要重新读取对话历史，下一次回复会更慢，并消耗更多 token。'),
    options: [{ value: '1', label: t('确认切换') }, { value: '2', label: t('不切换') }] }
}

// CLI 单独保存信任，不读取 QingCode 的项目信任。只转发用户的点选，不因项目已受信任而代选。
function trustDecision(panel: TerminalPanel, page: TerminalChatReadResult): TerminalDecisionView | undefined {
  const menu = page.decision?.kind === 'trust' ? claudeTrustMenu(panel.text) : undefined
  if (!menu) return
  return { revision: page.revision, screenSeq: page.decision!.seq, kind: 'menu', trust: true,
    title: menu.repository ? t('Claude 询问是否信任此仓库') : t('Claude 询问是否信任此目录'),
    detail: [menu.location.replace(/^Opened from(?=\s|$)/mu, t('打开自')), menu.note,
      t('信任后，这里的文件可以不经询问直接运行代码。Claude CLI 单独保存这项选择，不读取 QingCode 的项目信任。')].filter(Boolean).join('\n'),
    options: [
      { value: 'yes', label: menu.repository ? t('信任此仓库') : t('信任此目录') },
      { value: 'no', label: t('不信任并退出'), description: t('Claude CLI 会结束，不保存选择。') },
    ] }
}

const planChoices: Record<string, () => string> = {
  'Yes, and use auto mode': () => t('批准，使用自动模式'),
  'Yes, auto-accept edits': () => t('批准，自动接受编辑'),
  'Yes, manually approve edits': () => t('批准，逐次确认编辑'),
}

// CLI 局部重绘后，「Yes」「No」右侧可能残留上一帧的一个字符。逗号引出限定语，有续行说明时选项并不完整，均保留原文。
function withoutResidue({ label, description }: TerminalDecisionView['options'][number]): string {
  return (!description && /^(Yes|No)\s*[^\s,]$/u.exec(label)?.[1]) || label
}

const dashes = /^\s*╌+\s*$/u

/**
 * 被裁掉顶部的审批从会话记录补回完整命令。屏幕上可见的命令须与唯一一条未完成命令的结尾一致，
 * 同一批有多个命令时不会配错。对不上时只显示可见部分，并说明还有多少行没显示。
 */
function clippedDetail(rows: string[], hidden: number, entries: readonly TerminalTranscriptEntry[]): { detail: string; partial?: true } {
  const end = rows.findLastIndex((row) => dashes.test(row))
  const top = rows.findLastIndex((row, i) => i < end && dashes.test(row))
  const visible = normalizeTerminalPrompt(rows.slice(top + 1, Math.max(0, end)).join('\n'))
  const finished = new Set(entries.flatMap((entry) => entry.kind === 'toolResult' ? [entry.toolId] : []))
  const matches = visible ? entries.flatMap((entry) => entry.kind === 'tool' && !finished.has(entry.toolId) &&
    entry.command && normalizeTerminalPrompt(entry.command).endsWith(visible) ? [entry] : []) : []
  if (matches.length === 1) {
    const [tool] = matches
    return { detail: [tool!.description, tool!.command, ...rows.slice(end + 1)].filter(Boolean).join('\n') }
  }
  return { partial: true, detail: [t('上方还有 {count} 行未显示，请先在终端查看完整内容。', { count: hidden }), '',
    ...rows.filter((row) => !dashes.test(row))].join('\n') }
}

// 按原生菜单的编号转发用户点选。标题、问题、命令及持久授权的限定语均保留，不推断或预选答案。
export function terminalDecision(panel: TerminalPanel, page: TerminalChatReadResult, planText?: string,
  entries: readonly TerminalTranscriptEntry[] = []): TerminalDecisionView | undefined {
  const kind = panel.kind
  if (kind === 'menu') return resumeDecision(panel, page) ?? trustDecision(panel, page) ?? switchDecision(panel, page)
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
  const editor = ask ? questionEditor(rows) : undefined
  const footer = editor?.footer ?? rows.findLastIndex((line) => /(?:enter to (?:select|confirm|submit)|space to toggle|tab to amend|esc to cancel)/iu.test(line))
  if (footer < 1) return
  let end = footer
  while (!editor && end > 0 && /(?: ·| · esc| · esc to)$/iu.test(rows[end - 1]!)) end--
  // 审批底栏的提示较多，窄屏可能在任意一项中间折行，从它的第一项算起。
  const amend = ask ? -1 : rows.findLastIndex((row) => /^\s?tab to amend ·/iu.test(row))
  if (amend > 0 && amend < end && !rows.slice(amend).some((row) => /^\s*(?:❯|[1-9]\.\s)/u.test(row))) end = amend
  const hints = rows.slice(end).join(' ').replace(/\s+/gu, ' ')
  if (!/esc to cancel$/iu.test(hints)) return
  const menu = rows.slice(0, end)
  const start = menu.findLastIndex((row) => /^\s*(?:❯\s*)?1\.\s+/u.test(row))
  const asked = menu.slice(0, Math.max(0, start)).join(' ').trim()
  // 计划审批的正文画在问题上方，长计划会滚出屏幕，改从会话记录取全文。
  const plan = !ask && /\bWould you like to proceed\?$/iu.test(asked)
  if (start < 1 || (!ask && !plan && !/Do you want to [^?]*\?$/iu.test(asked))) return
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
  if (plan) {
    // 最后一项是意见输入框。光标停在那里时数字会被当成文字，只能在终端继续。要改计划时按 Esc 退回，再从聊天说明。
    const feedback = options.pop()!
    if (feedback.selected || !/^(?:Tell Claude what to change|No, keep planning)$/u.test(feedback.label) ||
      !options.length || options.some((o) => !/^Yes\b/u.test(o.label) || o.checked != null)) return
    return { ...base, kind: 'plan', title: t('批准计划'), detail: planText || t('请先在终端查看完整计划。'),
      options: options.map((o) => ({ value: o.value, label: planChoices[o.label]?.() ?? o.label, description: o.description })),
      cancel: t('继续规划') }
  }
  if (!ask) {
    for (const option of [options[0]!, options.at(-1)!]) option.label = withoutResidue(option)
    if (options[0]?.label !== 'Yes' || !/^No\b/u.test(options.at(-1)!.label) || options.some((o) => o.checked != null)) return
    options[0]!.label = t('允许本次操作')
    if (options.at(-1)!.label === 'No') options.at(-1)!.label = t('拒绝')
    return { ...base, title, detail, options,
      ...(panel.hiddenLines ? clippedDetail(menu.slice(0, start), panel.hiddenLines, entries) : {}) }
  }
  if (tabs && options.length === 2 && options[0]!.label === 'Submit answers' && options[1]!.label === 'Cancel') {
    return { ...base, title, detail, previous: true, cancel: undefined, options: [
      { value: '1', label: t('提交回答') }, { value: '2', label: t('取消') },
    ] }
  }
  const multi = options.some((option) => option.checked != null)
  if (multi && !options.every((option) => option.checked != null)) return
  if (editor) {
    const input = questionInput(rows, editor)
    if (!input || multi !== editor.multi || selected[0] !== options.at(-1)) return
    const custom = input.text === customPlaceholder
    if (multi && input.checked === custom) return
    return { ...base, title, detail, options: [], custom, multi,
      backToOptions: multi ? custom : editor.navigable,
      customText: custom ? undefined : input.text,
      confirm: custom ? undefined : multi ? t('加入选择') : t('提交回答') }
  }
  if (!multi && !/enter to select/iu.test(hints)) return
  if (multi && !(focusSubmit ? /enter to confirm/iu : /space to toggle/iu).test(hints)) return
  for (const option of options) {
    if (option.description === option.label) delete option.description
  }
  const last = options.at(-1)!
  if (last.label === customPlaceholder) {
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

/** 提问里混入了上一屏的横线：CLI 只重画变化的部分，旧内容没有擦净时选项文字不可信，须整屏重绘。 */
export function decisionHasResidue({ kind, detail, options }: TerminalDecisionView): boolean {
  return kind === 'question' && [detail, ...options.flatMap(({ label, description }) => [label, description ?? ''])]
    .some((text) => /[─━]{5}/u.test(text))
}

/** 提问和 CLI 菜单都是让用户作选择，待处理提示按回答显示，其余按审批显示。 */
export function isTerminalQuestion(view: Pick<TerminalDecisionView, 'kind'> | undefined): boolean {
  return view?.kind === 'question' || view?.kind === 'menu'
}

export function decisionValueAllowed(view: TerminalDecisionView, value: string): boolean {
  if (value === 'confirm') return !!view.confirm
  if (value === 'cancel') return !!view.cancel
  if (value === 'next') return !!view.next
  if (value === 'previous') return !!view.previous
  if (value === 'up' && view.backToOptions) return true
  if (value.startsWith('text:')) return !!view.custom && !!value.slice(5).trim()
  return view.options.some((o) => o.value === value)
}

// 自定义回答先粘贴，只有同一问题的最后一项完整回显了用户正文才允许提交。
export function customAnswerEcho(before: string, after: string, body: string): boolean {
  const beforeRows = before.split('\n')
  const afterRows = after.split('\n')
  const beforeEditor = questionEditor(beforeRows)
  const afterEditor = questionEditor(afterRows)
  if (!beforeEditor || !afterEditor || beforeEditor.multi !== afterEditor.multi) return false
  const original = questionInput(beforeRows, beforeEditor)
  const echoed = questionInput(afterRows, afterEditor)
  return !!original && !!echoed && original.text === customPlaceholder && !original.checked &&
    echoed.text !== customPlaceholder && echoed.checked === beforeEditor.multi && panelIdentity(original.question) === panelIdentity(echoed.question) &&
    original.navigation === echoed.navigation && matchesPromptBody(echoed.text, body)
}
