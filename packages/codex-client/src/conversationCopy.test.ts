import { expect, it, vi } from 'vitest'
import type { CodexRpcLike } from './api'
import type { ThreadView } from './conversation'
import { readConversationMarkdown, readConversationStoragePath } from './conversationCopy'

it('把未加载的旧消息按时间顺序和当前消息一起复制，不改变界面历史', async () => {
  const view: ThreadView = {
    id: 'thread', status: 'running', activeTurnId: 'current', pendingApprovals: [], historyCursor: { turns: 'older' },
    items: [
      { kind: 'user', id: 'question', text: '查看附件', files: ['/work/report.md'], images: ['data:image/png;base64,payload'] },
      { kind: 'command', id: 'command', command: 'pwd', output: '/work', status: 'completed' },
      { kind: 'agent', id: 'answer', text: '**正在读取**', streaming: true },
      { kind: 'user', id: 'pending', text: '等待回显的消息', pending: true },
    ],
  }
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) => ({
    data: [{ id: cursor, status: 'completed', items: cursor === 'older'
      ? [{ id: 'middle', type: 'agentMessage', text: '较早的回答' }, { id: 'answer', type: 'agentMessage', text: '旧版本' }]
      : [{ id: 'first', type: 'userMessage', content: [{ type: 'text', text: '第一条消息' }] }] }],
    nextCursor: cursor === 'older' ? 'first' : null,
  }))
  const markdown = await readConversationMarkdown({ rpc: { request: request as CodexRpcLike['request'] },
    threadId: view.id, view, title: '检查 [报告]', agent: 'pi', isCurrent: () => true })
  expect(markdown).toBe('# 检查 \\[报告\\]\n\n## 用户\n\n第一条消息\n\n## pi\n\n较早的回答\n\n## 用户\n\n查看附件\n\n- 附件：/work/report.md\n- 图片附件（1）\n\n## pi\n\n**正在读取**\n')
  expect(request.mock.calls.map(([, { cursor }]) => cursor)).toEqual(['older', 'first'])
  expect(view.historyCursor).toEqual({ turns: 'older' })
  expect(view.items).toHaveLength(4)
})

it('更早一页读取失败时，不返回可能被当成完整对话的文本', async () => {
  const rpc: CodexRpcLike = { request: vi.fn().mockRejectedValue(new Error('连接中断')) }
  await expect(readConversationMarkdown({ rpc, threadId: 'thread', title: '报告', agent: 'Codex', isCurrent: () => true,
    view: { id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [], historyCursor: { turns: 'older' },
      items: [{ kind: 'agent', id: 'latest', text: '最近一条回复', streaming: false }] },
  })).rejects.toThrow('连接中断')
})

it.each([
  '/home/agent/.codex/sessions/2026/11/30/rollout-thread-a.jsonl',
  '/home/agent/.codex/sessions/2026/11/30/rollout-thread-b.jsonl',
  '/sessions\\with-backslash/pi-session 记录.jsonl',
  '/session.jsonl',
  'C:\\Users\\agent\\sessions\\rollout.jsonl',
  'D:/sessions/current/session.jsonl',
  '\\\\?\\D:\\session.jsonl',
  '\\\\host\\share\\session.jsonl',
])('保留目标机返回的完整会话路径 %s', async (path) => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'thread', path, cwd: '/work' } })
  await expect(readConversationStoragePath({ request }, 'thread')).resolves.toBe(path)
  expect(request).toHaveBeenCalledExactlyOnceWith('thread/read', { threadId: 'thread', includeTurns: false })
})

it.each([
  { path: null },
  { path: 'relative/session.jsonl' },
  { path: 'D:session.jsonl' },
  { ephemeral: true, path: '/temp/session.jsonl' },
])('没有持久存储绝对路径时不使用工作目录代替（%j）', async (metadata) => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'thread', cwd: '/work', ...metadata } })
  await expect(readConversationStoragePath({ request }, 'thread')).resolves.toBeNull()
})

it('返回另一个会话时拒绝复制其路径', async () => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'other', path: '/sessions/other.jsonl' } })
  await expect(readConversationStoragePath({ request }, 'thread')).rejects.toThrow('返回的对话与所选对话不一致')
})
