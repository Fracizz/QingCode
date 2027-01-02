import { encodeFrame, MAX_FRAME_BYTES, type ServerMessage } from '@qn/protocol'
import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SendModeHistory } from './sendModeHistory'
import { JsonRpcAgentHost, OVERSIZE_RESPONSE } from './agentHost'

type Message = Record<string, unknown>

class FakeAgent extends JsonRpcAgentHost {
  readonly sent: Message[] = []
  protected async openAgent() { return {} }
  protected agentStatus() { return { running: true } }
  protected sendToAgent(msg: Message) { this.sent.push(msg) }
  protected detachAgent() {}
  protected closeAgent() {}
  receive(msg: Message) { this.emit(msg) }
  exit() { this.emitExit({ code: 1, signal: null }) }
}

function harness(agent = 'codex', sendModes?: SendModeHistory) {
  const replies: Array<{ clientId: number; msg: unknown }> = []
  const broadcastRecv = vi.fn()
  const host = new FakeAgent({
    sendModes,
    send(clientId, frame: ServerMessage) {
      encodeFrame(frame)
      if (frame.t === 'codex.recv') replies.push({ clientId, msg: frame.msg })
    },
    broadcastRecv, broadcastEvt: vi.fn(), log: vi.fn(),
  }, agent, agent)
  return { host, replies, broadcastRecv }
}

const resume = { id: 7, method: 'thread/resume', params: { threadId: 'a', excludeTurns: true } }
const read = { id: 7, method: 'thread/read', params: { threadId: 'b', includeTurns: false } }
const metadata = { thread: { id: 'a', turns: [] }, model: 'saved', turnsBackwardsCursor: 'latest' }

it('requests one Codex summary and drops oversized previews without affecting the regular page', () => {
  const { host, replies } = harness()
  host.handleClientMessage(1, { id: 1, method: 'qingcode/history/preview', params: { threadId: 'a', limit: 99 } }, true)
  expect(host.sent[0]).toEqual({ id: expect.any(String), method: 'thread/turns/list',
    params: { threadId: 'a', cursor: null, limit: 1, sortDirection: 'desc', itemsView: 'summary' } })
  const result = { data: [{ id: 'last', items: [{ type: 'agentMessage', text: '中'.repeat(23000) }] }] }
  host.receive({ id: host.sent[0]!.id, result })
  expect(replies[0]).toEqual({ clientId: 1, msg: { id: 1, error: OVERSIZE_RESPONSE } })
  host.handleClientMessage(1, resume, true, 8)
  host.receive({ id: host.sent[1]!.id, result: metadata })
  host.receive({ id: host.sent[2]!.id, result })
  expect(replies[1]).toMatchObject({ msg: { result: { qingcodeHistoryPage: { result } } } })
})

it.each(['codex', 'claude', 'pi'])('%s 同一请求带回原游标的历史首页，保留元数据与轮次装饰', (agent) => {
  const { host, replies, broadcastRecv } = harness(agent)
  const tokenUsage = { total: { totalTokens: 42 } }
  host.receive({ method: 'thread/tokenUsage/updated', params: { threadId: 'a', tokenUsage } })
  host.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'turn', durationMs: 13 } } })
  host.handleClientMessage(1, resume, false, 8)
  const [first] = host.sent
  expect(first).toEqual({ ...resume, id: expect.any(String) })
  host.receive({ id: first!.id, jsonrpc: '2.0', result: metadata })
  expect(replies).toEqual([])
  const second = host.sent[1]!
  expect(second.id).not.toEqual(first!.id)
  expect(second).toEqual({ id: expect.any(String), method: 'thread/turns/list', params: {
    threadId: 'a', cursor: 'latest', limit: 8, sortDirection: 'desc', itemsView: 'full',
  } })
  const page = { data: [{ id: 'turn' }], nextCursor: 'older', backwardsCursor: 'latest' }
  host.receive({ id: second.id, result: page })
  expect(replies).toEqual([{ clientId: 1, msg: { id: 7, jsonrpc: '2.0', result: {
    ...metadata, thread: { ...metadata.thread, tokenUsage },
    qingcodeHistoryPage: { result: { ...page, data: [{ id: 'turn', durationMs: 13 }] } },
  } } }])
  expect(broadcastRecv).toHaveBeenCalledTimes(2)
  expect(host.lastSeq).toBe(2)
})

it('不同客户端使用相同请求 ID，直连读取和本地恢复乱序返回，分页错误只交给原请求', () => {
  const { host, replies } = harness()
  host.handleClientMessage(1, resume, false, 4)
  host.handleClientMessage(2, read, true, 32)
  const other = { thread: { id: 'b', turns: [] } }
  host.receive({ id: host.sent[1]!.id, result: other })
  host.receive({ id: host.sent[0]!.id, result: metadata })
  expect(host.sent[2]).toMatchObject({ method: 'thread/turns/list', params: { threadId: 'b', cursor: null, limit: 32 } })
  expect(host.sent[3]).toMatchObject({ method: 'thread/turns/list', params: { threadId: 'a', cursor: 'latest', limit: 4 } })
  expect(new Set(host.sent.map((msg) => msg.id)).size).toBe(4)
  const error = { code: -32601, message: 'Method not found', data: 'legacy' }
  const page = { data: [], nextCursor: null }
  host.receive({ id: host.sent[3]!.id, result: page })
  host.receive({ id: host.sent[2]!.id, error })
  expect(replies).toEqual([
    { clientId: 1, msg: { id: 7, result: { ...metadata, qingcodeHistoryPage: { result: page } } } },
    { clientId: 2, msg: { id: 7, result: { ...other, qingcodeHistoryPage: { error } } } },
  ])
})

it.each([
  [resume, undefined, metadata],
  [resume, 4, { thread: { id: 'a', turns: [{ id: 'inline' }] } }],
  [resume, 4, { thread: { id: 'mismatch', turns: [] } }],
  [{ ...resume, params: { threadId: 'a' } }, 4, metadata],
  [{ ...resume, params: { ...resume.params, threadId: '' } }, 4, { thread: { id: '', turns: [] } }],
  [{ ...read, params: { threadId: 'a', includeTurns: true } }, 4, metadata],
  [{ ...read, params: { threadId: 'a', includeTurns: false, qingcodeStoragePathOnly: true } }, 4, metadata],
  [{ ...resume, method: 'thread/fork' }, 4, metadata],
] as const)('请求条件不符或已有内联历史，保持原来的单次转发 %#', (msg, limit, result) => {
  const { host, replies } = harness('claude')
  host.handleClientMessage(1, msg, true, limit)
  host.receive({ id: host.sent[0]!.id, result })
  expect(host.sent).toHaveLength(1)
  expect(replies).toEqual([{ clientId: 1, msg: { id: 7, result } }])
})

it('断线清除待返回的元数据和首页，Agent 退出仅通知仍连接的请求一次', () => {
  const { host, replies } = harness()
  for (const clientId of [1, 2, 3]) host.handleClientMessage(clientId, resume, false, 8)
  host.detach(1)
  for (const request of host.sent.slice()) host.receive({ id: request.id, result: metadata })
  expect(host.sent).toHaveLength(5)
  host.detach(2)
  host.exit()
  for (const request of host.sent.slice(3)) host.receive({ id: request.id, result: { data: [] } })
  expect(replies).toEqual([{ clientId: 3, msg: { id: 7, error: { code: -32000, message: 'codex 已退出' } } }])
})

it('合并后超过帧上限时仅返回元数据，元数据本身超限时保留原错误', () => {
  const { host, replies } = harness()
  const large = 'x'.repeat(MAX_FRAME_BYTES)
  host.handleClientMessage(1, resume, false, 8)
  host.receive({ id: host.sent[0]!.id, result: metadata })
  host.receive({ id: host.sent[1]!.id, result: { data: [{ text: large }] } })
  expect(replies).toEqual([{ clientId: 1, msg: { id: 7, result: metadata } }])
  host.handleClientMessage(2, resume, false, 8)
  host.receive({ id: host.sent[2]!.id, result: { ...metadata, model: large } })
  host.receive({ id: host.sent[3]!.id, result: { data: [] } })
  expect(replies[1]).toEqual({ clientId: 2, msg: { id: 7, error: OVERSIZE_RESPONSE } })
})

it.each(['codex', 'claude', 'pi'])('%s 跨客户端重连挡住同一消息的重复提交，明确拒绝后允许再试', agent => {
  const { host, replies } = harness(agent)
  const params = { threadId: 'thread', clientUserMessageId: 'af5db714-8a60-47f7-85c2-705835515bed', input: [] }
  const send = (id: number, threadId = params.threadId) =>
    host.handleClientMessage(id, { id, method: 'turn/start', params: { ...params, threadId } })
  send(1)
  send(2)
  expect(host.sent).toHaveLength(1)
  expect(replies.at(-1)).toMatchObject({ clientId: 2, msg: { id: 2, error: { data: { code: 'delivery_unconfirmed' } } } })
  host.receive({ id: host.sent[0]!.id, error: { code: -32602, message: 'invalid' } })
  send(3)
  expect(host.sent).toHaveLength(2)
  host.receive({ id: host.sent[1]!.id, result: { turn: { id: 'turn' } } })
  host.detach(3)
  send(4)
  expect(host.sent).toHaveLength(2)
  send(5, 'other')
  expect(host.sent).toHaveLength(3)
})

it.each([
  { sizes: [100, 100, 700, 100], keep: 2 },
  { sizes: [2000, 100], keep: 1 },
])('远程历史页超过字节上限时按能放下的 $keep 轮重读一次，沿用原游标和元数据', ({ sizes, keep }) => {
  const { host, replies } = harness()
  const turns = sizes.map((size, i) => ({ id: `t${i}`, text: 'x'.repeat(size) }))
  host.handleClientMessage(1, resume, false, 8, 800)
  host.receive({ id: host.sent[0]!.id, result: metadata })
  host.receive({ id: host.sent[1]!.id, result: { data: turns, nextCursor: null } })
  expect(replies).toEqual([])
  expect(host.sent[2]).toEqual({ ...host.sent[1], id: expect.any(String), params: { ...host.sent[1]!.params as object, limit: keep } })
  // 重读期间内容又变大也不再缩，避免来回请求。
  const page = { data: turns.slice(0, keep), nextCursor: 'older' }
  host.receive({ id: host.sent[2]!.id, result: page })
  expect(host.sent).toHaveLength(3)
  expect(replies).toEqual([{ clientId: 1, msg: { id: 7, result: { ...metadata, qingcodeHistoryPage: { result: page } } } }])
})

it('翻页同样受限，单轮超限、非正文分页和本机连接原样返回', () => {
  const list = { id: 8, method: 'thread/turns/list', params: { threadId: 'a', cursor: 'c', limit: 32, itemsView: 'full' } }
  const big = { id: 't', text: 'x'.repeat(2000) }
  const run = (msg: Message, data: unknown[], bytes?: number) => {
    const { host } = harness()
    host.handleClientMessage(1, msg, true, undefined, bytes)
    host.receive({ id: host.sent[0]!.id, result: { data } })
    return host.sent.map(({ params }) => (params as Message).limit)
  }
  expect(run(list, [big, big], 800)).toEqual([32, 1])
  expect(run(list, [big], 800)).toEqual([32])
  expect(run({ ...list, params: { ...list.params, itemsView: 'notLoaded' } }, [big, big], 800)).toEqual([32])
  expect(run(list, [big, big])).toEqual([32])
})

it.each(['codex', 'claude', 'pi'])('%s 通知核对只返回序号，响应时再次校验进程和请求世代', (agent) => {
  const { host } = harness(agent)
  const request = { id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'a', questions: [{ question: 'private' }] } }
  host.receive({ method: 'turn/started', params: { threadId: 'a', turn: { id: 'turn' } } })
  host.receive(request)
  const first = host.notificationSnapshot()
  expect(first).toMatchObject({ through: 2, running: ['a'], requests: [2], completed: [] })
  expect(JSON.stringify(first)).not.toContain('private')
  const reply = { id: 7, result: { answers: {} } }
  host.handleClientMessage(1, { ...reply, qingcodeNotification: { instance: 'other', seq: 2 } })
  host.receive({ method: 'serverRequest/resolved', params: { requestId: 7 } })
  host.receive({ ...request, params: { ...request.params, threadId: 'b' } })
  host.handleClientMessage(1, { ...reply, qingcodeNotification: { instance: first.instance, seq: 2 } }, true)
  expect(host.sent).toEqual([])
  expect(host.notificationSnapshot().requests).toEqual([4])
  for (let n = 0; n < 2; n++) host.handleClientMessage(1, { ...reply, qingcodeNotification: { instance: first.instance, seq: 4 } }, true)
  expect(host.sent).toEqual([reply])
  host.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'turn', status: 'completed' } } })
  expect(host.notificationSnapshot()).toMatchObject({ through: 5, running: [], requests: [], completed: [5] })
  host.receive({ method: 'turn/started', params: { threadId: 'a', turn: { id: 'again' } } })
  expect(host.notificationSnapshot().completed).toEqual([])
  host.exit()
  expect(host.notificationSnapshot().running).toEqual([])
})

it.each(['claude', 'codex', 'pi'])('keeps %s insert metadata outside prompts and restores it after restart', (agent) => {
  const root = mkdtempSync(join(tmpdir(), 'qn-modes-'))
  const open = () => harness(agent, new SendModeHistory(root, vi.fn()))
  try {
    const { host, broadcastRecv } = open()
    const input = [{ type: 'text', text: 'same' }]
    const params = { threadId: 'a', input, clientUserMessageId: 'client' }
    host.handleClientMessage(1, { id: 1, method: 'turn/start', params: { ...params, qingcodeInsert: true } })
    expect(host.sent[0]?.params).toEqual(params)
    const item = { type: 'userMessage', id: 'native', content: input }
    host.receive({ method: 'item/completed', params: { threadId: 'a', turnId: 'new', item: { ...item, clientId: 'client' } } })
    expect(broadcastRecv.mock.calls[0]?.[1].params.item).toMatchObject({ ...item, sendMode: 'insert' })
    const other = open()
    other.host.handleClientMessage(2, { id: 2, method: 'thread/turns/list', params: { threadId: 'a' } })
    other.host.receive({ id: other.host.sent[0]?.id, result: { data: [
      { id: 'new', items: [{ ...item }, { ...item, id: 'unrelated' }] },
    ] } })
    expect(other.replies[0]?.msg).toMatchObject({ result: { data: [{ items: [
      { ...item, sendMode: 'insert' }, { ...item, id: 'unrelated' },
    ] }] } })
    const history = other.replies[0]?.msg as { result: { data: { items: Message[] }[] } }
    expect(history.result.data[0]?.items[1]).not.toHaveProperty('sendMode')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('binds Codex steering to its actual turn, clearing rejected intents on a normal retry', () => {
  const root = mkdtempSync(join(tmpdir(), 'qn-steering-'))
  try {
    const { host, broadcastRecv } = harness('codex', new SendModeHistory(root, vi.fn()))
    for (const id of ['one', 'two', 'three']) {
      const params = { threadId: 'a', input: [], clientUserMessageId: id }
      host.handleClientMessage(1, { id, method: 'turn/steer', params: { ...params, expectedTurnId: 'first' } })
      if (id === 'three') {
        host.receive({ id: host.sent.at(-1)?.id, error: { code: -32602, message: 'rejected' } })
        host.handleClientMessage(1, { id: 'retry', method: 'turn/start', params })
      }
      const item = { type: 'userMessage', id: 'native-' + id, clientId: id, content: [] }
      host.receive({ method: 'item/completed', params: { threadId: 'a', turnId: id === 'one' ? 'first' : 'second', item } })
    }
    expect(broadcastRecv.mock.calls.map(([, msg]) => msg.params.item.steering)).toEqual(['currentTurn', 'nextTurn', undefined])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['codex', 'claude', 'pi'])('%s 把回复完成、分叉和删除交给网页副本存储', (agent) => {
  const replyPages = { notification: vi.fn(), response: vi.fn() }
  const host = new FakeAgent({ replyPages, send: vi.fn(), broadcastRecv: vi.fn(), broadcastEvt: vi.fn(), log: vi.fn() }, agent, agent)
  const completed = { method: 'item/completed', params: { threadId: 'a', item: { type: 'agentMessage', id: 'i', text: '回复' } } }
  host.receive(completed)
  host.receive({ method: 'thread/deleted', params: { threadId: 'a' } })
  expect(replyPages.notification).toHaveBeenNthCalledWith(1, agent, expect.objectContaining(completed))
  expect(replyPages.notification).toHaveBeenNthCalledWith(2, agent, expect.objectContaining({ method: 'thread/deleted' }))
  host.handleClientMessage(1, { id: 1, method: 'thread/fork', params: { threadId: 'a', ephemeral: true } })
  host.receive({ id: host.sent.at(-1)!.id, result: { thread: { id: 'b' } } })
  expect(replyPages.response).toHaveBeenCalledWith(agent, expect.objectContaining({ method: 'thread/fork', threadId: 'a', ephemeral: true }),
    expect.objectContaining({ thread: expect.objectContaining({ id: 'b' }) }))
})
