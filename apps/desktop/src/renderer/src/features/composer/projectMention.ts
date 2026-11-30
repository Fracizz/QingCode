// 工作区和主对话位于不同的面板，按目标和项目传递一次性的引用请求。
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'

type Receiver = (text: string) => void
type ProjectReceivers = { mention: Receiver; quote?: Receiver; fileReference?: Receiver }
let active: ({ targetId: string; root: string } & ProjectReceivers) | null = null

export function receiveProjectMentions(targetId: string, root: string, receivers: ProjectReceivers) {
  const receiver = { targetId, root, ...receivers }
  active = receiver
  return () => {
    if (active === receiver) active = null
  }
}

function projectReceiver(targetId: string, root: string) {
  if (active?.targetId !== targetId) return null
  const project = toWorkspaceRoot(root)
  if (active.root !== root &&
      (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(project) || !isSamePath(toWorkspaceRoot(active.root), project, 'windows'))) return null
  return active
}

export function addProjectMention(targetId: string, root: string, relative: string): boolean {
  const receive = projectReceiver(targetId, root)?.mention
  if (!relative || !receive) return false
  receive(relative)
  return true
}

export function addProjectTerminalQuote(targetId: string, root: string, quote: string): boolean {
  const receive = projectReceiver(targetId, root)?.quote
  if (!quote.trim() || !receive) return false
  receive(quote)
  return true
}

export function addProjectFileReference(targetId: string, root: string, reference: string): boolean {
  const receive = projectReceiver(targetId, root)?.fileReference
  if (!receive) return false
  receive(reference)
  return true
}

export function appendProjectFileReference(draft: string, reference: string): string {
  const separator = draft && !draft.endsWith('\n') ? '\n' : ''
  return `${draft}${separator}${reference}\n`
}
