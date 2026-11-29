import { expect, it, vi } from 'vitest'
import type { CodexRpcLike } from './api'
import type { ThreadView } from './conversation'
import { readConversationDirectory, readConversationMarkdown } from './conversationCopy'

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
  ['/home/agent/.codex/sessions/2026/rollout.jsonl', '/home/agent/.codex/sessions/2026'],
  ['/sessions\\with-backslash/rollout.jsonl', '/sessions\\with-backslash'],
  ['/session.jsonl', '/'],
  ['C:\\Users\\agent\\sessions\\rollout.jsonl', 'C:\\Users\\agent\\sessions'],
  ['D:\\session.jsonl', 'D:\\'],
  ['\\\\?\\D:\\session.jsonl', '\\\\?\\D:\\'],
  ['\\\\host\\share\\session.jsonl', '\\\\host\\share'],
  ['relative/session.jsonl', null],
  [null, null],
])('按目标机路径格式读取 %s 的对话存储目录', async (path, directory) => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'thread', path, cwd: '/work' } })
  await expect(readConversationDirectory({ request }, 'thread')).resolves.toBe(directory)
  expect(request).toHaveBeenCalledExactlyOnceWith('thread/read', { threadId: 'thread', includeTurns: false })
})
