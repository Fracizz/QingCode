import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Json } from '../agentV2'
import { emptyMapState, mapSdkMessage } from './items'
import { ClaudeServerRequests } from './serverRequests'

let cwd: string
beforeEach(async () => { cwd = await mkdtemp(path.join(tmpdir(), 'qn-claude-approval-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(cwd, { recursive: true, force: true })
})

function setup(...tools: Json[]) {
  const sent: Json[] = []
  const notes: unknown[] = []
  const requests = new ClaudeServerRequests((message) => sent.push(message), (note) => notes.push(note))
  const state = mapSdkMessage({ type: 'assistant', message: { id: 'm', content: tools.map((tool) => ({ type: 'tool_use', ...tool })) } },
    { threadId: 't', turnId: 'turn', cwd }, emptyMapState()).state
  return { sent, notes, requests, session: { meta: { id: 't', cwd }, turnId: 'turn' as string | null, state } }
}

describe('写入审批', () => {
  it('按会话目录解析相对路径，已有文件标记 overwrite，且不带出旧内容', async () => {
    await writeFile(path.join(cwd, 'old.txt'), '旧的机密')
    const { sent, requests, session } = setup()
    void requests.canUseTool(session, 'Write', { file_path: 'old.txt', content: '新' }, {})
    void requests.canUseTool(session, 'Write', { file_path: path.join(cwd, 'new.txt'), content: '新' }, {})
    // 无法检查的路径当作不存在。
    void requests.canUseTool(session, 'Write', { file_path: 'bad\0name', content: '新' }, {})
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    const changes = Object.assign({}, ...sent.map((message) => (message.params as Json).fileChanges as Json))
    expect(changes).toEqual({
      'old.txt': { type: 'add', content: '新', overwrite: true },
      [path.join(cwd, 'new.txt')]: { type: 'add', content: '新' },
      'bad\0name': { type: 'add', content: '新' },
    })
    expect(JSON.stringify(sent)).not.toContain('机密')
  })

  it('检查文件期间取消或退出，不再发出审批', async () => {
    const { sent, requests, session } = setup()
    const abort = new AbortController()
    const cancelled = requests.canUseTool(session, 'Write', { file_path: 'a', content: '' }, { signal: abort.signal })
    abort.abort()
    const closed = requests.canUseTool(session, 'Write', { file_path: 'b', content: '' }, {})
    requests.close()
    expect([await cancelled, await closed]).toMatchObject([{ behavior: 'deny' }, { behavior: 'deny' }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).toEqual([])
  })
})

describe('审批限制与撤回', () => {
  it('不可长期允许的请求只给单次选项，旧客户端仍选「本对话允许」时不带规则', async () => {
    const { sent, requests, session } = setup()
    const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }]
    const pending = requests.canUseTool(session, 'Bash', { command: 'ls' }, { suggestions, suppressAlwaysAllowRule: true })
    expect(sent[0]!.params).toMatchObject({ availableDecisions: ['accept', 'decline', 'cancel'] })
    requests.resolve({ id: sent[0]!.id, result: { decision: 'acceptForSession' } })
    expect(await pending).toEqual({ behavior: 'allow', updatedPermissions: [] })
    void requests.canUseTool(session, 'Bash', { command: 'ls' }, { suggestions })
    expect(sent[1]!.params).not.toHaveProperty('availableDecisions')
  })

  it('Claude 取消请求后通知客户端撤下卡片', async () => {
    const { sent, notes, requests, session } = setup()
    const abort = new AbortController()
    const pending = requests.canUseTool(session, 'Bash', { command: 'ls' }, { signal: abort.signal })
    abort.abort()
    expect(await pending).toMatchObject({ behavior: 'deny' })
    expect(notes).toEqual([{ method: 'serverRequest/resolved', params: { threadId: 't', requestId: sent[0]!.id } }])
  })
})

describe('审批答复后的步骤开始时间', () => {
  const answers: [string, string, Json, PermissionResult['behavior']][] = [
    ['允许', 'Bash', { decision: 'accept' }, 'allow'],
    ['拒绝', 'Bash', { decision: 'decline' }, 'deny'],
    ['回答提问', 'AskUserQuestion', { answers: { q0: { answers: ['绿'] } } }, 'allow'],
  ]
  it.each(answers)('%s时记到会话的新状态上', async (_, name, result, behavior) => {
    vi.spyOn(Date, 'now').mockReturnValue(5000)
    const input = { command: 'ls', questions: [{ question: '颜色？', options: [{ label: '绿' }, { label: '红' }] }] }
    const { sent, requests, session } = setup({ id: 'tool', name, input }, { id: 'other', name: 'Bash', input: {} })
    const before = session.state
    const pending = requests.canUseTool(session, name, input, { toolUseID: 'tool' })
    requests.resolve({ id: sent[0]!.id, result })
    expect(await pending).toMatchObject({ behavior })
    const id = String(before.toolItems.tool!.id)
    expect(session.state.toolItems.tool).toMatchObject({ startedAtMs: 5000 })
    expect(session.state.items[id]).toMatchObject({ startedAtMs: 5000 })
    expect(session.state.toolItems.other).not.toHaveProperty('startedAtMs')
    expect(before.toolItems.tool).not.toHaveProperty('startedAtMs')
  })

  it('没有 tool use ID 或找不到条目时不改状态', () => {
    const { sent, requests, session } = setup()
    const before = session.state
    void requests.canUseTool(session, 'Bash', {}, {})
    void requests.canUseTool(session, 'Bash', {}, { toolUseID: 'missing' })
    for (const { id } of sent) requests.resolve({ id, result: { decision: 'accept' } })
    expect(session.state).toBe(before)
  })
})
