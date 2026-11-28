// 工作区和主对话位于不同的面板，按目标和项目传递一次性的引用请求。
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'

type Receiver = (relative: string) => void
let active: { targetId: string; root: string; receive: Receiver; receiveQuote?: Receiver } | null = null

export function receiveProjectMentions(targetId: string, root: string, receive: Receiver, receiveQuote?: Receiver) {
  const receiver = { targetId, root, receive, receiveQuote }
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
  const receive = projectReceiver(targetId, root)?.receive
  if (!relative || !receive) return false
  receive(relative)
  return true
}

export function addProjectTerminalQuote(targetId: string, root: string, quote: string): boolean {
  const receive = projectReceiver(targetId, root)?.receiveQuote
  if (!quote.trim() || !receive) return false
  receive(quote)
  return true
}
