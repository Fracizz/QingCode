import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { openThreadHistory, readThreadHistoryPage, type CodexRpcLike } from './api'
import { emptyState, loadThread, mergeSubagentHistory, type ItemView, type ThreadView } from './conversation'
import type { TerminalChatRpc } from './terminalChat'
import { terminalTranscriptItems } from './terminalTranscript'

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

/** pages 从新到旧排列，同一条消息只保留较新的版本。 */
function conversationMarkdown(title: string, agent: string, pages: Message[][]): string | null {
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
    if (cursors.has(key)) throw new Error(t('对话历史分页未前进，请重试'))
    cursors.add(key)
    const page = await readThreadHistoryPage(rpc, threadId, earlier, isCurrent)
    pages.push(messagesOf(loadThread(emptyState(), { id: threadId, turns: page.turns }).threads[threadId]!.items))
    earlier = page.earlier
  }

  if (!isCurrent()) return null
  return conversationMarkdown(title, agent, pages)
}

/** CLI 正在写入时可能短暂读不到会话记录，稍后重读。 */
const TRANSCRIPT_ATTEMPTS = 3
const TRANSCRIPT_RETRY_MS = 300

/** 终端聊天没有 SDK 对话，按终端绑定只读翻完会话记录。 */
export async function readTerminalConversationMarkdown({ read, termId, sessionId, title, agent }: {
  read: TerminalChatRpc['read']
  termId: string
  sessionId: string
  title: string
  agent: string
}): Promise<string | null> {
  const readPage = async (before?: string) => {
    for (let attempt = 1; ; attempt++) {
      const page = await read({ termId, sessionId, ...(before === undefined ? {} : { before }) })
      // 新会话提交首条消息前还没有会话文件。
      if (!page.unavailable || (before === undefined && page.newChat)) return page
      if (attempt === TRANSCRIPT_ATTEMPTS) throw new Error(t('暂时读不到对话记录，请重试'))
      await new Promise((resolve) => setTimeout(resolve, TRANSCRIPT_RETRY_MS))
    }
  }
  const pages: TerminalTranscriptEntry[][] = []
  const cursors = new Set<string>()
  let before: string | undefined
  do {
    const page = await readPage(before)
    // 游标失效时目标会改回最新一页，不能接在已读内容前面。
    if (before !== undefined && page.reset) throw new Error(t('对话记录已变化，请重试'))
    pages.push(page.entries)
    before = page.before
    if (before !== undefined) {
      if (cursors.has(before)) throw new Error(t('对话历史分页未前进，请重试'))
      cursors.add(before)
    }
  } while (before !== undefined)
  // 提问与回答可能跨页，合并后再转换。
  return conversationMarkdown(title, agent, [messagesOf(terminalTranscriptItems(pages.reverse().flat()))])
}

export async function readConversationStoragePath(rpc: CodexRpcLike | undefined, threadId: string, agent?: AgentKind): Promise<string | null> {
  if (!rpc) throw new Error(t('请先连接当前 Agent'))
  const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false,
    ...(agent === 'claude' ? { qingcodeStoragePathOnly: true } : {}) })
  if (thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
  const path = thread.path
  if (thread.ephemeral || typeof path !== 'string' || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path)) return null
  // 不按客户端系统转换路径，保留目标机返回的会话文件名和分隔符。
  return path
}
