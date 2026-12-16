// 工作区和主对话位于不同的面板，按目标和项目传递一次性的引用请求。
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { formatMention } from './mentions'

type Receiver = (text: string) => void
type ProjectReceivers = {
  mention: Receiver
  quote?: (text: string, comment?: string, focusComposer?: boolean) => void
  quoteKey?: string
  fileReference?: Receiver
}
let active: ({ targetId: string; root: string } & ProjectReceivers) | null = null

/**
 * 当前显示的 Agent 终端（终端对话）的输入框。preferred 为真（终端最大化盖住主聊）时，
 * 文件、引用和批注填进该 CLI 的输入框，不再写进被盖住的主对话草稿去抢窗口；
 * 主对话没有可用输入框（如终端对话只读）时也交给终端。fill 返回 false 表示终端无法输入，由终端自己提示。
 */
type TerminalReceiver = {
  targetId: string; root: string; preferred: () => boolean; fill: (text: string) => boolean
  /** 终端聊天视图与主聊一致，把引用作为引用块和批注加入草稿；原始终端没有时按 Markdown 引用填入。 */
  quote?: (text: string, comment?: string) => boolean
}
let terminal: TerminalReceiver | null = null

export function receiveProjectMentions(targetId: string, root: string, receivers: ProjectReceivers) {
  const receiver = { targetId, root, ...receivers }
  active = receiver
  return () => {
    if (active === receiver) active = null
  }
}

export function receiveTerminalProjectInput(targetId: string, root: string, receiver: Omit<TerminalReceiver, 'targetId' | 'root'>) {
  const current = { targetId, root, ...receiver }
  terminal = current
  return () => {
    if (terminal === current) terminal = null
  }
}

function sameProject(receiver: { targetId: string; root: string } | null, targetId: string, root: string): boolean {
  if (receiver?.targetId !== targetId) return false
  const project = toWorkspaceRoot(root)
  return receiver.root === root ||
    (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(project) && isSamePath(toWorkspaceRoot(receiver.root), project, 'windows'))
}

function projectReceiver(targetId: string, root: string) {
  return sameProject(active, targetId, root) ? active : null
}

/** 终端对话优先：返回要填入的终端；没有则返回 null，走主对话输入框。 */
function terminalReceiver(targetId: string, root: string): TerminalReceiver | null {
  if (!terminal || !sameProject(terminal, targetId, root)) return null
  return terminal.preferred() || !projectReceiver(targetId, root) ? terminal : null
}

/** 引用与批注在 CLI 输入框里按 Markdown 引用块填入，批注接在引用后面。 */
export function terminalQuoteText(quote: string, comment?: string): string {
  const quoted = quote.trim().split(/\r?\n/).map((line) => line ? `> ${line}` : '>').join('\n')
  return comment?.trim() ? `${quoted}\n\n${comment.trim()}` : quoted
}

export function addProjectMention(targetId: string, root: string, relative: string): boolean {
  if (!relative) return false
  const cli = terminalReceiver(targetId, root)
  if (cli) {
    cli.fill(`${formatMention(relative)} `)
    return true
  }
  const receive = projectReceiver(targetId, root)?.mention
  if (!receive) return false
  receive(relative)
  return true
}

export function addProjectTerminalQuote(targetId: string, root: string, quote: string): boolean {
  if (!quote.trim()) return false
  const cli = terminalReceiver(targetId, root)
  if (cli) {
    if (!cli.quote?.(quote)) cli.fill(terminalQuoteText(quote))
    return true
  }
  const receive = projectReceiver(targetId, root)?.quote
  if (!receive) return false
  receive(quote)
  return true
}

/** 网页批注只交给当前 Agent 终端；没有可用终端时返回 false，不写进被盖住的主对话草稿。 */
export function addTerminalAnnotation(targetId: string, root: string, quote: string, comment: string): boolean {
  if (!terminal || !sameProject(terminal, targetId, root)) return false
  // 多处批注会连续填入，末尾空行避免下一处引用接在这条意见后面。
  return terminal.quote?.(quote, comment) || terminal.fill(`${terminalQuoteText(quote, comment)}\n\n`)
}

/** 批注确认前可切换会话，提交时重新查找输入框并校验原草稿。 */
export function prepareProjectDiffAnnotation(targetId: string, root: string, draftKey: string, quote: string) {
  const receiver = () => {
    const cli = terminalReceiver(targetId, root)
    if (cli) return (text: string, comment?: string) => { if (!cli.quote?.(text, comment)) cli.fill(terminalQuoteText(text, comment)) }
    const current = projectReceiver(targetId, root)
    return current?.quoteKey === draftKey ? current.quote : undefined
  }
  if (!quote.trim() || !receiver()) return null
  return (comment: string): boolean => {
    const receive = receiver()
    if (!receive) return false
    receive(quote, comment, false)
    return true
  }
}

export function addProjectFileReference(targetId: string, root: string, reference: string): boolean {
  const cli = terminalReceiver(targetId, root)
  if (cli) {
    cli.fill(`${reference} `)
    return true
  }
  const receive = projectReceiver(targetId, root)?.fileReference
  if (!receive) return false
  receive(reference)
  return true
}

export function appendProjectFileReference(draft: string, reference: string): string {
  const separator = draft && !draft.endsWith('\n') ? '\n' : ''
  return `${draft}${separator}${reference}\n`
}
