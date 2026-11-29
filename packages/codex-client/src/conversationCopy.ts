import { t } from '../../protocol/src/i18n'
import { openThreadHistory, readThreadHistoryPage, type CodexRpcLike } from './api'
import { emptyState, loadThread, mergeSubagentHistory, type ItemView, type ThreadView } from './conversation'

type Message = Extract<ItemView, { kind: 'user' | 'agent' }>

function messagesOf(items: readonly ItemView[]): Message[] {
  return items.filter((item): item is Message => item.kind === 'agent' || (item.kind === 'user' && !item.pending))
}

function inlineMarkdown(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').replace(/[\\`*_\[\]<>#~&]/g, '\\$&')
}

function messageBody(item: Message): string {
  if (item.kind === 'agent') return item.text
  const attachments = [
    ...(item.files ?? []).map((path) => `- ${t('附件：{path}', { path: inlineMarkdown(path) })}`),
    ...(item.skills ?? []).map((name) => `- ${t('技能：{name}', { name: inlineMarkdown(name) })}`),
    // 图片只留数量，避免把二进制内容或目标机图片地址写进共享文本。
    ...(item.images?.length ? [`- ${t('图片附件（{count}）', { count: item.images.length })}`] : []),
  ]
  return [item.text, attachments.join('\n')].filter((part) => part.trim()).join('\n\n')
}

export async function readConversationMarkdown({ rpc, threadId, view, title, agent, isCurrent }: {
  rpc?: CodexRpcLike
  threadId: string
  view?: ThreadView
  title: string
  agent: string
  isCurrent: () => boolean
}): Promise<string | null> {
  if (!isCurrent()) return null
  let earlier = view?.historyCursor
  let latest = view?.items ?? []
  if (earlier === undefined) {
    if (!rpc) throw new Error(t('请先连接当前 Agent'))
    const history = await openThreadHistory(rpc, threadId, 'read', isCurrent)
    const saved = loadThread(emptyState(), history.thread).threads[threadId]!.items
    latest = mergeSubagentHistory(saved, latest, [])
    earlier = history.earlier
  }

  // 分页只用于本次复制，保留界面中的消息窗口和滚动位置。
  const pages = [messagesOf(latest)]
  const cursors = new Set<string>()
  while (earlier) {
    if (!rpc) throw new Error(t('请先连接当前 Agent'))
    const key = 'items' in earlier ? JSON.stringify([earlier.turn.id, earlier.items]) : JSON.stringify([earlier.turns])
    if (cursors.has(key)) throw new Error(t('会话历史分页未前进，请重试'))
    cursors.add(key)
    const page = await readThreadHistoryPage(rpc, threadId, earlier, isCurrent)
    pages.push(messagesOf(loadThread(emptyState(), { id: threadId, turns: page.turns }).threads[threadId]!.items))
    earlier = page.earlier
  }

  if (!isCurrent()) return null
  const seen = new Set<string>()
  const sections: string[] = []
  for (const page of pages) {
    for (const item of page.reverse()) {
      if (seen.has(item.id)) continue
      const body = messageBody(item)
      if (!body.trim()) continue
      seen.add(item.id)
      sections.push(`## ${item.kind === 'user' ? t('用户') : agent}\n\n${body}`)
    }
  }
  return sections.length ? `# ${inlineMarkdown(title.trim())}\n\n${sections.reverse().join('\n\n')}\n` : null
}

export async function readConversationDirectory(rpc: CodexRpcLike | undefined, threadId: string): Promise<string | null> {
  if (!rpc) throw new Error(t('请先连接当前 Agent'))
  const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false })
  if (thread?.id !== threadId) throw new Error(t('返回的会话与所选会话不一致，请重试'))
  const path = thread.path
  if (typeof path !== 'string' || !path) return null
  const driveRoot = /^(?:\\\\\?\\)?[a-z]:[\\/]/i.exec(path)?.[0]
  const windows = Boolean(driveRoot) || path.startsWith('\\\\')
  if (!windows && !path.startsWith('/')) return null
  const split = windows ? Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) : path.lastIndexOf('/')
  if (split === path.length - 1) return null
  return path.slice(0, split === 0 || driveRoot?.length === split + 1 ? split + 1 : split)
}
