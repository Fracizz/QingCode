import type { TermAgentStatus } from '../../protocol/src/workspace'
import { withoutTerminalImageMarkers, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'

export type TerminalPanel = {
  kind: 'permission' | 'question' | 'mode' | 'usage' | 'context' | 'compact' | 'sideQuestion' | 'menu'
  text: string
  /** 审批比屏幕高时，CLI 裁去顶部的行数。text 只含屏幕上可见的部分。 */
  hiddenLines?: number
}

// 无人值守时 CLI 在审批说明里逐秒倒数，如「will automatically block this request in 0:31」。窄屏会在任意空白处折行。
const countdown = /\bautomatically\s[^?]{1,60}?\sin\s+(\d+(?::\d{2})+)/giu

// 命令正文也可能含同样的句子，CLI 自己的说明总在最后。
function panelCountdown(text: string) {
  const match = Array.from(text.matchAll(countdown)).at(-1)
  if (!match) return
  const end = match.index + match[0].length
  return { time: match[1]!, start: end - match[1]!.length, end }
}

/** 识别同一张面板用的文本：只忽略倒计时的数字，其余内容须完全一致。 */
export function panelIdentity(text: string): string {
  const found = panelCountdown(text)
  return found ? text.slice(0, found.start) + text.slice(found.end) : text
}

/** 审批卡片在倒计时期间保持不变，只把说明里的剩余时间换成终端当前显示的值。 */
export function withLiveCountdown(detail: string, panel: string | undefined): string {
  const shown = panelCountdown(detail)
  const live = shown && panel ? panelCountdown(panel) : undefined
  return shown && live ? detail.slice(0, shown.start) + live.time + detail.slice(shown.end) : detail
}

const divider = /^\s*[─▔]{8,}\s*$/u
const prompt = /^\s*❯(?:\s|$)/u
const textOnly = (line: string) => line.replace(/^\s*│\s?|\s*│\s*$/gu, '').trimEnd()

// Claude 自行排版输入区，xterm 的 isWrapped 不会标出这些折行。
// 只在屏幕换行处匹配原文换行或断点处的空格，正文中的空格和缩进必须一致。
export function matchesPromptBody(visible: string, text: string): boolean {
  const expected = text.replace(/\r\n?/gu, '\n').replace(/\t/gu, '    ').trimEnd()
  let offset = 0
  // CLI 软折行不裁空格：断点处的连续空格可能留在上一行末（读屏时被裁掉）、独占一行，或折到下一行行首。
  // slack 记录已在断点吸收、仍可对应下一行行首空格的数量。
  let slack = 0
  // ConPTY 可能用空格把折行前的一行补满，读屏保留这些显式空格。行尾空格一律按断点处理。
  const rows = visible.split('\n').map((row) => row.replace(/ +$/u, ''))
  for (const [index, row] of rows.entries()) {
    let body = row
    if (index > 0) {
      let spaces = 0
      // CLI 折行时可能省略引用里的不换行空格。行内仍逐字核对。
      while (expected[offset + spaces] === ' ' || expected[offset + spaces] === '\u00a0') spaces++
      if (/^ *$/u.test(row)) {
        // 空行可能完全没画，也可能只画了 CLI 的两格前缀。优先对应原文中的空行。
        let at = offset + spaces
        if (expected[at] === '\n') {
          at++
          while (expected[at] === ' ' || expected[at] === '\u00a0') at++
          if (expected[at] === '\n') {
            offset = at
            slack = 0
            continue
          }
        }
        // 否则只能是软折行时独占一行的空格，原文此处必须有空格。
        if (!spaces) return false
        offset += spaces
        slack += spaces
        continue
      }
      if (!row.startsWith('  ')) return false
      body = row.slice(2)
      if (expected[offset + spaces] === '\n') {
        // 原文换行：行尾空格已被裁掉，下一行的缩进必须原样一致。
        offset += spaces + 1
      } else {
        const lead = /^[ \u00a0]*/u.exec(body)![0].length
        if (lead > spaces + slack) return false
        offset += spaces
        body = body.slice(lead)
      }
      slack = 0
    }
    if (!expected.startsWith(body, offset)) return false
    offset += body.length
  }
  return offset === expected.length
}

/**
 * 输入框里的内容是否就是这条已发消息。发出后马上停止时，CLI 会把原文连同图片占位退回输入框。
 * 图片只认编号：张数和编号都须与记录一致，同文但换了图片的草稿不算。
 */
export function matchesSentPrompt(visible: string, entry: TerminalTranscriptEntry): boolean {
  if (entry.kind !== 'user' || entry.bodyDigest) return false
  const count = entry.imageCount ?? 0
  if (!count) return matchesPromptBody(visible, entry.text)
  // 窄屏会在占位内部的空格处折行。
  const shown = visible.replace(/\[Image\s+#(\d+)\]/gu, '[Image #$1]')
  const body = withoutTerminalImageMarkers(entry.text, count)
  const shownBody = withoutTerminalImageMarkers(shown, count)
  if (body === entry.text || shownBody === shown) return false
  const markers = (text: string, rest: string) => text.slice(0, text.length - rest.length).replace(/\s+/gu, '')
  return markers(shown, shownBody) === markers(entry.text, body) && matchesPromptBody(shownBody, body)
}

// 只展示有本轮会话证据的可见正文。终端的断行和缩进是排版结果，不写入消息历史或思考区。
export function replyFrame(lines: string[], last: TerminalTranscriptEntry | undefined): string | undefined {
  if (last?.kind !== 'user' || !last.text.trim()) return
  const bottom = lines.findLastIndex((line) => divider.test(line))
  const top = lines.findLastIndex((line, i) => i < bottom && divider.test(line))
  if (top < 1 || bottom !== top + 2 || lines[top + 1]?.trim() !== '❯') return
  const sent = lines.findLastIndex((line, i) => i < top && prompt.test(line))
  if (sent < 0) return
  // 圆点只能出现在左侧标记列，正文内部的项目符号不能作为新回复起点。
  const start = lines.findIndex((line, i) => i > sent && i < top && /^[⏺●]\s/u.test(line))
  if (start < 0) return
  const shown = [lines[sent]!.trimStart().slice(2), ...lines.slice(sent + 1, start)]
    .join('\n').trimEnd()
  const count = last.imageCount ?? 0
  const expected = withoutTerminalImageMarkers(last.text, count)
  const visible = withoutTerminalImageMarkers(shown, count)
  if (!expected.trim() || (count && visible === shown) || !matchesPromptBody(visible, expected)) return
  // 有编号的历史记录还要逐一比对编号，不能拿同文但不同图的旧回复当预览。
  if (expected !== last.text) {
    const markers = (text: string, body: string) => text.slice(0, text.length - body.length).replace(/\s+/gu, '')
    if (markers(shown, visible) !== markers(last.text, expected)) return
  }
  const first = lines[start]!.slice(2)
  if (/^[\w.-]+\(|^(?:Thinking|Reading|Writing|Running|Searching|Editing)\b.*…/u.test(first)) return
  const body = [first]
  for (let i = start + 1; i < top; i++) {
    const line = lines[i]!
    if (/^\s*[✳✢✽✶✻✱·*\u2800-\u28ff].*…/u.test(line) || /esc to interrupt/iu.test(line)) break
    if (line.trim() && (!line.startsWith('  ') || /^\s*⎿/u.test(line))) return
    body.push(line.slice(2))
  }
  const result = body.join('\n').trimEnd()
  if (result && result.length <= 8192) return result
}

// 预览可以被下一帧替换。只显示两次采样共有的内容，单行也能提前出现。
export function stablePreview(previous?: string, next?: string): string | undefined {
  if (!previous || !next) return
  if (next.startsWith(previous)) return previous
  // CLI 会在补齐 Markdown 或折行时改写末行。继续显示已确认的完整行，避免每次改写都撤下预览。
  let i = 0
  while (i < previous.length && previous[i] === next[i]) i++
  const end = previous.lastIndexOf('\n', i - 1)
  if (end > 0) return previous.slice(0, end)
}

// Auto 检查不可用时，CLI 先在 working 期间显示模式选择，再弹出无编号的逐次审批。
// 只认末尾完整面板，不从历史告警、单个 Yes/No 或命令输出推断用户的选择。
function autoModePanel(lines: string[], working: boolean): TerminalPanel | undefined {
  const start = lines.findLastIndex((line) => divider.test(line))
  if (start < 0 || lines.length - start > 60) return
  const rows = lines.slice(start + 1).map(textOnly).map((line) => line.trim()).filter(Boolean)
  const text = rows.join('\n')
  if (text.length > 4096) return
  // 竖屏和较窄的双窗会同时折行标题、审批原因和按键提示。只合并已定位面板内的空白。
  const compact = text.replace(/\s+/gu, ' ')
  if (!/esc to cancel$/iu.test(compact)) return
  if (working && compact.startsWith("Auto mode can't check actions in this session ") &&
      !rows.some((line) => prompt.test(line)) &&
      /enter to stay in auto mode · shift\+tab to leave for accept edits mode and stop · esc to cancel$/iu.test(compact)) {
    return { kind: 'mode', text }
  }
  // 允许问题和底栏软折行，原生选项仍须各占一行，底栏之后不能有新输出。
  const form = /\nDo\s+you\s+want\s+to\s+proceed\?\n((?:❯[ \t]+No\nYes|No\n❯[ \t]+Yes)\ntab\s+to\s+amend\s+·(?:[^·❯]{1,60}·)*\s+esc\s+to\s+cancel)$/iu.exec(text)
  if (!form || rows[0] !== 'Tool use') return
  const details = text.slice(0, form.index)
  if (!details.replace(/\s+/gu, ' ').endsWith('this one needs your approval')) return
  return { kind: 'permission', text: [details.replace(/^╌+\n/gmu, ''), 'Do you want to proceed?', form[1]].join('\n') }
}

// 审批比屏幕高时，CLI 裁去顶部（含上边框），并在选项与底栏之间标出「↑ 39 more lines」。
// 只认选项之后、底栏之前的这一行，命令正文里的同样文字不算。
function clippedApproval(lines: string[], selected: number): { row: number; count: number } | undefined {
  for (let row = selected + 1; row < lines.length; row++) {
    const count = /^\s*↑\s+(\d+)\s+more\s+lines?$/u.exec(textOnly(lines[row]!))?.[1]
    if (!count) continue
    const footer = lines.slice(row + 1).map(textOnly).join(' ').replace(/\s+/gu, ' ').trim()
    return /^tab to amend ·[^❯]*\besc to cancel$/iu.test(footer) ? { row, count: Number(count) } : undefined
  }
}

function decision(lines: string[], kind: 'permission' | 'question'): TerminalPanel | undefined {
  const selected = lines.findLastIndex((line) => /^\s*❯\s*\d+[.)]\s/u.test(textOnly(line)))
  if (selected < 0 && kind === 'question') {
    const start = lines.findLastIndex((line) => divider.test(line))
    const rows = lines.slice(start + 1).map(textOnly).filter((line) => line.trim())
    const text = rows.join('\n').trim()
    if (start >= 0 && /^Ask\s/u.test(text) && text.length <= 4096 &&
        /❯\s+Submit\s+enter to confirm · esc to cancel$/iu.test(text)) return { kind, text }
  }
  if (selected < 0) return
  const clipped = kind === 'permission' ? clippedApproval(lines, selected) : undefined
  if (clipped) lines = lines.filter((_, i) => i !== clipped.row)
  // 上边框已被裁掉时整屏都是这张面板，屏幕上残留的横线属于命令正文。
  const start = clipped ? -1 : lines.findLastIndex((line, i) => i < selected && (divider.test(line) || /^\s*╭─+/u.test(line)))
  if (!clipped && (start < 0 || lines.length - start > 60)) return
  const body = lines.slice(start + 1).map(textOnly).filter((line) => line.trim() && (clipped || (!divider.test(line) && !/^\s*╰─/u.test(line))))
  if (body.some((line) => /^\s*❯(?!\s*\d+[.)])/u.test(line)) ||
    body.filter((line) => /^\s*(?:❯\s*)?\d+[.)]\s/u.test(line)).length < 2) return
  const text = body.join('\n').trim()
  if (text.length <= (clipped ? 32_768 : 4096) && /[?？]|Enter to (?:confirm|select|submit)|space to toggle/iu.test(text)) {
    return clipped ? { kind, text, hiddenLines: clipped.count } : { kind, text }
  }
}

// 审批 Hook 可能丢失、晚到，或被随后的提交、子任务和其他工具事件盖过，这时状态仍是运行中或已结束，聊天会一直显示运行却不提示。
// 没有阻塞状态佐证时只认屏幕末尾的完整审批：确认问题、从 Yes 到 No 的编号选项和底栏都在，且之后没有新输出。
const openApproval = /\bDo\s+you\s+want\s+to\s[^?]*\?\n\s*(?:❯\s*)?1\.\s+Yes\b[^]*\n\s*(?:❯\s*)?[2-9]\.\s+No\b[^]*\besc\s+to\s+cancel$/iu

function unreportedApproval(lines: string[]): TerminalPanel | undefined {
  const panel = decision(lines, 'permission')
  return panel && openApproval.test(panel.text) ? panel : undefined
}

// CLI 自行弹出的选择菜单（恢复方式、项目 MCP 服务、外部 CLAUDE.md 导入等）没有专门的 Hook，只能从屏幕识别。
// 输入框下方还有一条边框，最后一条边框之后仍有选中标记和确认底栏，说明菜单占用了输入框。
function nativeMenu(lines: string[]): TerminalPanel | undefined {
  const start = lines.findLastIndex((line) => divider.test(line))
  if (start < 0 || lines.length - start > 60) return
  const rows = lines.slice(start + 1).map(textOnly).filter((line) => line.trim())
  const selected = rows.findIndex((line) => prompt.test(line))
  if (selected < 1 || rows.findLastIndex((line) => prompt.test(line)) !== selected) return
  if (!/\benter to (?:confirm|select|continue)\b[^❯]{0,120}\besc to [a-z ]{1,24}$/iu.test(rows.slice(selected + 1).join(' ').replace(/\s+/gu, ' ').trim())) return
  const text = rows.join('\n').trim()
  if (text.length <= 4096) return { kind: 'menu', text }
}

export type TerminalPanelOption = { index: number; label: string; selected: boolean }

/**
 * 审批和提问面板的编号选项，供聊天里点选。多选题（复选框）需要逐项切换再提交，
 * 编号不能直接完成选择，返回空列表交给终端处理。
 */
export function terminalPanelOptions(panel: TerminalPanel | undefined): TerminalPanelOption[] {
  if (!panel || (panel.kind !== 'permission' && panel.kind !== 'question')) return []
  const lines = panel.text.split('\n')
  if (lines.some((line) => /[☐☑☒◻◼]|\[[ x✓✔]\]/u.test(line))) return []
  const options: TerminalPanelOption[] = []
  for (const line of lines) {
    const match = /^\s*(❯\s*)?([1-9])[.)]\s+(.+?)\s*$/u.exec(line)
    if (!match) continue
    const index = Number(match[2])
    if (options.some((option) => option.index === index)) return []
    options.push({ index, label: match[3]!, selected: !!match[1] })
  }
  // 编号须从 1 连续，否则可能是正文里的列表而非面板选项。
  return options.length >= 2 && options.every((option, i) => option.index === i + 1) ? options : []
}

// 会话有名称后，CLI 弹出审批时可能在底栏下方残留一条带名称的输入框边框（批准计划时会自动命名）。
// 只在 Hook 已报告等待处理时去掉，其余状态仍要求底栏之后没有任何内容。
function withoutNamedBorder(lines: string[]): string[] {
  const last = lines.findLastIndex((line) => line.trim())
  return last > 0 && /^\s*─{8,}\s\S.*\s─+\s*$/u.test(lines[last]!) ? lines.slice(0, last) : lines
}

/** 只读当前面板。提问需阻塞 Hook，审批面板和 CLI 自行弹出的菜单完整时以屏幕为准，不依赖阻塞事件。 */
export function readTerminalPanel(lines: string[], status?: TermAgentStatus, command?: string): TerminalPanel | undefined {
  if (status?.source === 'hook' && status.state === 'blocked') lines = withoutNamedBorder(lines)
  if (status?.source === 'hook' && (status.state === 'working' || (status.state === 'blocked' && status.kind === 'permission'))) {
    const auto = autoModePanel(lines, status.state === 'working')
    if (auto) return auto
  }
  if (status?.source === 'hook' && status.state !== 'blocked') {
    const approval = unreportedApproval(lines)
    if (approval) return approval
  }
  if (status?.state === 'blocked') {
    if (status.source === 'hook' && (status.kind === 'permission' || status.kind === 'question')) {
      return decision(lines, status.kind)
    }
    return
  }
  if (command?.startsWith('/btw ') && status?.source === 'hook' && (status.state === 'idle' || status.state === 'done')) {
    const start = lines.findLastIndex((line) => divider.test(line))
    if (start < 0) return
    const rows = lines.slice(start + 1).map((line) => line.trimEnd()).filter(Boolean)
    // CLI 可能在同一面板上方列出旧问题。只认最后一项，且必须与本次命令（窄屏截断前缀）相符。
    const header = rows.findLastIndex((line) => /^  \/btw /u.test(line))
    if (header < 0 || rows.slice(0, header).some((line) => !/^  \/btw /u.test(line))) return
    const shown = rows[header]!.trimStart()
    if (shown !== command && !(shown.endsWith('…') && shown.length >= 13 && command.startsWith(shown.slice(0, -1)))) return
    const footer = rows.findIndex((row, i) => i > header && !row.startsWith('    '))
    if (footer <= header + 1 || !/^(?:.* · )?esc to close$/iu.test(rows.slice(footer).map((row) => row.trim()).join(' '))) return
    const answer = rows.slice(header + 1, footer).map((line) => line.slice(4)).join('\n')
    const text = command.slice(5) + '\n\n' + answer
    if (text.length <= 8192) return { kind: 'sideQuestion', text }
    return
  }
  if (command === '/usage') {
    const header = lines.findLastIndex((line) => /\bSettings\b.*\bUsage\b|^\s*Usage\s*$/u.test(line))
    if (header < 0) return
    const section = lines.slice(header + 1).map(textOnly).join(' ').replace(/\s+/gu, ' ')
    if (!/esc to (?:cancel|close|exit|dismiss)/iu.test(section) || section.includes('❯')) return
    const windows = Array.from(section.matchAll(/(Current (?:session|week)(?: \([^)\n]{1,48}\))?)\s+[█▁-▟░▒▓ ]*(\d{1,3}% used)(?: (Resets .{1,72}?)(?= Current | Esc |$))?/giu))
    if (windows.length) return { kind: 'usage', text: windows.slice(0, 5).map(([, name, usage, reset]) =>
      [name, usage, reset].filter(Boolean).join(' · ')).join('\n') }
  }
  if (command === '/context') {
    const header = lines.findLastIndex((line) => /^\s*(?:⎿\s*)?Context usage\s*$/iu.test(line))
    if (header < 0) return
    const rows: string[] = []
    for (const line of lines.slice(header + 1)) {
      if (divider.test(line) || prompt.test(line)) break
      const match = /(?:^|\s)((?:[\w.-]+ · )?[\d.,]+[mk]?\s*\/\s*[\d.,]+[mk]? tokens.*|(?:System prompt|System tools|MCP tools|Custom agents|Memory files|Skills|Messages|Free space|Autocompact buffer)\s*:?\s*[\d.,]+[km]? tokens.*)$/iu.exec(line)
      if (match) rows.push(match[1]!.slice(0, 140))
    }
    if (rows.length) return { kind: 'context', text: rows.slice(0, 12).join('\n') }
  }
  if (command === '/compact') {
    const row = lines.findLast((line) => /^\s*[✳✢✽✶✻✱·*\u2800-\u28ff⎿]?\s*Compact(?:ing|ed) (?:conversation|context)\b/iu.test(line))
    if (row) return { kind: 'compact', text: row.trim().slice(0, 140) }
  }
  if (status?.state !== 'working') return nativeMenu(lines)
}
