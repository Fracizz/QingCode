import { OPENCODE_BASE, OPENCODE_GO_BASE } from '@qn/protocol'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { itemViewFromRaw } from '../../../codex-client/src/conversationItems'
import { findChatMessages } from '../../../codex-client/src/chatFind'
import { JsonRpcAgentHost } from '../agentHost'
import { messagesToThread, parsePiSteer } from '../pi/history'
import { asRecord, type Json } from '../agentV2'
import { TranslationService } from './service'
import { configuration, defaults } from './provider'
import { messageBody, protect } from './text'

let root: string
let service: TranslationService
const id = '19503c34-9026-4545-8319-45ca33fa8737'
const scope = { threadId: 'thread', agent: 'codex' }
const input = [{ type: 'text', text: '检查文件 src/index.ts', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,abc' }]
const send = { id: 1, method: 'turn/start', params: { threadId: scope.threadId, clientUserMessageId: id, input } }
const config = { ...defaults, enabled: true, apiKey: 'test-key' }
const messages: string[] = []
const reply = (content: string) => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 20 } })
class TestHost extends JsonRpcAgentHost {
  sent: Json[] = []
  protected async openAgent() { return {} }
  protected agentStatus() { return { running: true } }
  protected sendToAgent(msg: Json) { this.sent.push(msg) }
  protected detachAgent() {}
  protected closeAgent() {}
  receive(msg: Json) { this.emit(msg) }
}
function harness(agent: string) {
  const replies: unknown[] = []
  const host = new TestHost({
    translation: service, log: vi.fn(), broadcastEvt: vi.fn(), broadcastRecv: vi.fn(),
    send(_, frame) { if (frame.t === 'codex.recv') replies.push(frame.msg) },
  }, agent, agent)
  return { host, replies }
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'translate-'))
  service = new TranslationService(root)
  messages.length = 0
})
afterEach(() => {
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
})

it.each(['codex', 'claude', 'pi'])('%s delivers the translated prompt once and restores originals after restart', async agent => {
  const api = createServer(async (req, res) => {
    let body = ''
    for await (const buf of req) body += buf
    messages.push(body)
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer test-key') {
      res.writeHead(401).end()
      return
    }
    const masked = JSON.parse(body).messages[1].content as string
    res.end(JSON.stringify({ choices: [{ message: { content: masked.replace('检查文件', 'Check file') } }], usage: { total_tokens: 30 } }))
  })
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
  try {
    const address = api.address()
    if (!address || typeof address === 'string') throw new Error('Test server unavailable')
    await service.request('translation.configure', agent, { ...config, baseUrl: 'http://127.0.0.1:' + address.port + '/v1' }, true)
    const { host, replies } = harness(agent)
    host.handleClientMessage(1, send)
    host.handleClientMessage(2, { ...send, id: 2 })
    expect(replies[0]).toMatchObject({ id: 2, error: { data: { code: 'delivery_unconfirmed' } } })
    await vi.waitFor(() => expect(host.sent).toHaveLength(1))
    expect(messages).toHaveLength(1)
    expect(messages[0]).not.toContain('src/index.ts')
    expect(messages[0]).not.toContain('base64')
    const text = 'Check file src/index.ts\n\nPlease respond in Simplified Chinese.'
    expect(host.sent[0]).toMatchObject({ params: { clientUserMessageId: id, input: [{ type: 'text', text }, input[1]] } })
    const native = agent === 'claude' ? id : 'native'
    const item = { type: 'userMessage', id: native, clientId: id, content: [{ type: 'text', text }] }
    const params = { threadId: 'thread', turnId: 'turn', item }
    host.receive({ method: 'item/started', params })
    host.receive({ id: host.sent[0]!.id, result: { turn: { id: 'turn', items: [item] } } })
    const view = itemViewFromRaw(item, 0, false)
    expect(view).toMatchObject({ text: input[0]!.text, translation: { text } })
    expect(findChatMessages([view], 'Check file')).toEqual([id])
    expect(findChatMessages([view], '检查文件')).toEqual([id])
    service = new TranslationService(root)
    const restored = harness(agent)
    await service.request('translation.toggle', agent, { threadId: 'thread', enabled: false }, false)
    const read = { id: 3, method: 'thread/turns/list', params: { threadId: 'thread' } }
    restored.host.handleClientMessage(2, read)
    const raw = { type: 'userMessage', id: native, clientId: agent === 'claude' ? null : id, content: item.content }
    restored.host.receive({ id: restored.host.sent[0]!.id, result: { data: [{ id: 'turn', items: [raw] }] } })
    expect(restored.replies[0]).toMatchObject({ id: 3, result: { data: [{ items: [{ qingcodeTranslation: { original: input[0]!.text, sent: text } }] }] } })
    expect(service.history.search(agent, 'thread', text)).toBe(input[0]!.text)
    expect(messages).toHaveLength(1)
    const settings = await service.request('translation.read', agent, scope, false)
    expect(settings).toMatchObject({ active: false, override: false, requests: 1, tokens: 30 })
    expect(JSON.stringify(settings)).not.toContain(config.apiKey)
  } finally {
    api.close()
  }
})

it('keeps translation off by default and bypasses controls, quotes and literal blocks', () => {
  const { host } = harness('codex')
  host.handleClientMessage(1, send)
  expect(host.sent[0]).toMatchObject({ params: send.params })
  expect(messageBody([{ type: 'text', text: '/compact 用户' }])).toBeUndefined()
  expect(messageBody([{ type: 'text', text: '> 引用内容' }, ...input])?.body).toBe(input[0]!.text)
  expect(protect('先运行 pnpm test 检查 src/index.ts', 'English')!.masked).not.toMatch(/pnpm|test|src|index/)
  expect(protect('English only', 'English')).toBeUndefined()
  expect(protect('> 引用内容\n' + String.fromCharCode(96).repeat(3) + '脚本', 'English')).toBeUndefined()
  const masked = protect('不要改「继续」按钮和 https://example.org', 'English')!
  expect(masked.masked).not.toContain('继续')
  expect(() => masked.restore('Bad')).toThrow()
  expect(masked.restore(masked.masked)).toBe('不要改「继续」按钮和 https://example.org')
})

it('rejects bad provider responses without submitting and allows a retry with the same id', async () => {
  await service.request('translation.configure', 'codex', config, true)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply('unprotected')).mockResolvedValueOnce(new Response('internal secret', { status: 429 })))
  const { host, replies } = harness('codex')
  for (const n of [1, 2]) {
    host.handleClientMessage(1, send)
    await vi.waitFor(() => expect(replies.length).toBe(n))
    expect(replies[n - 1]).toMatchObject({ error: { data: { code: 'translation_failed' } } })
  }
  expect(JSON.stringify(replies)).not.toContain('internal secret')
  expect(host.sent).toHaveLength(0)
})

it.each(['cancel', 'disable'])('aborts before dispatch on %s and prevents later messages overtaking it', async action => {
  await service.request('translation.configure', 'codex', config, true)
  vi.stubGlobal('fetch', (_url: string, options: RequestInit) => new Promise((_, reject) => {
    options.signal!.addEventListener('abort', () => reject(new Error('cancelled')))
  }))
  const { host, replies } = harness('codex')
  host.handleClientMessage(1, send)
  host.handleClientMessage(2, { ...send, id: 3, params: { ...send.params, clientUserMessageId: 'second' } })
  expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ pending: true })
  if (action === 'cancel') await service.request('translation.cancel', 'codex', scope, false)
  else await service.request('translation.configure', 'codex', { ...config, enabled: false }, true)
  await vi.waitFor(() => expect(replies).toHaveLength(2))
  expect(host.sent).toEqual([])
})

it('uses the workspace catalog and never reuses a saved key for a different service', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'm' }, { id: 'm-free' }, { id: 'image', modalities: { output: ['image'] } }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await service.request('translation.models', 'codex', { ...defaults, baseUrl: OPENCODE_BASE }, true)).toEqual(['m'])
  expect(fetch).toHaveBeenCalledWith('https://opencode.ai/inference/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer test-key' } }))
  await expect(service.request('translation.configure', 'codex', defaults, false)).rejects.toThrow()
  expect(configuration({ ...defaults, baseUrl: 'https://example.com/v1' }, config).apiKey).toBeUndefined()
})

it('matches repeated prompts by identity and inherits confirmed rows in a fork only', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  const text = 'Check\n\nPlease respond in Simplified Chinese.'
  for (const [i, original] of ['检查', '核对'].entries()) {
    const call = { method: 'turn/start', threadId: 'thread', id: String(i) }
    const params = { input: [{ type: 'text', text: original }] }
    await service.prepare('codex', call, params)
    await service.prepare('codex', call, params)
    const item = { type: 'userMessage', clientId: call.id, id: 'i' + i, content: [{ text }] }
    service.history.notification('codex', { method: 'item/started', params: { threadId: 'thread', turnId: 't' + i, item } })
  }
  expect(fetch).toHaveBeenCalledTimes(2)
  service.history.response('codex', { method: 'thread/fork', threadId: 'thread', lastTurnId: 't0' }, { thread: { id: 'child' } })
  const items = ['0', '1', 'unknown'].map(clientId => ({ type: 'userMessage', clientId, content: [{ text }] }))
  service.history.response('codex', { method: 'thread/items/list', threadId: 'child' }, { data: items })
  expect(asRecord(asRecord(items[0])?.qingcodeTranslation)?.original).toEqual('检查')
  expect(items[1]).not.toHaveProperty('qingcodeTranslation')
  expect(items[2]).not.toHaveProperty('qingcodeTranslation')
})

it('skips only one send, cancels a skip and clears credentials without losing existing translations', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  const call = { method: 'turn/start', threadId: 'thread', id: 'item' }
  const params = { input: [{ type: 'text', text: '检查' }] }
  await service.request('translation.skip', 'codex', { ...scope, skip: true }, false)
  expect(service.prepare('codex', call, { input: [{ type: 'text', text: '/compact' }] })).toBeUndefined()
  expect(service.prepare('codex', call, params)).toBeUndefined()
  await service.request('translation.skip', 'codex', { ...scope, skip: true }, false)
  await service.request('translation.skip', 'codex', { ...scope, skip: false }, false)
  const result = await service.prepare('codex', call, params)
  expect(fetch).toHaveBeenCalledOnce()
  const item = { type: 'userMessage', id: 'native', clientId: 'item', content: result!.input }
  service.history.notification('codex', { method: 'item/completed', params: { threadId: 'thread', item } })
  await service.request('translation.clear', 'codex', scope, true)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ active: false, configured: false, hasKey: false })
  expect(service.history.search('codex', 'thread', 'Check\n\nPlease respond in Simplified Chinese.')).toBe('检查')
  service.history.notification('codex', { method: 'thread/deleted', params: { threadId: 'thread' } })
  expect(service.history.search('codex', 'thread', 'Check\n\nPlease respond in Simplified Chinese.')).toBeUndefined()
})

it('keeps private conversations in memory and does not translate generated continuation actions', async () => {
  await service.request('translation.configure', 'codex', config, true)
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => reply('Continue')))
  const params = { input: [{ type: 'text', text: '继续' }] }
  const call = { method: 'turn/start', threadId: 'thread', id }
  expect(service.prepare('codex', { ...call, id: '19503c34-5143-8545-8319-45ca33fa8737' }, params)).toBeUndefined()
  service.history.response('codex', { method: 'thread/start', threadId: '', ephemeral: true }, { thread: { id: 'thread' } })
  await service.prepare('codex', call, params)
  expect(fs.readdirSync(path.join(root, 'translation'))).toEqual(['settings.json'])
})

it('does not dispatch after the submitting client detaches during translation', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  const { host } = harness('codex')
  const command = { ...send, params: { ...send.params, input: [{ type: 'text', text: '检查' }] } }
  host.handleClientMessage(1, command)
  host.detach(1)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(host.sent).toHaveLength(0)
  host.handleClientMessage(2, command)
  await vi.waitFor(() => expect(host.sent).toHaveLength(1))
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('recovers a pi translation only for an unambiguous native timestamp', () => {
  const identity = parsePiSteer({ id: 'native-user', clientId: id, translated: true })!
  const ids = new Map([['7', identity]])
  const meta = { id: 'thread', cwd: '/work' }
  const message = { role: 'user', content: 'Check', timestamp: 7 }
  expect(messagesToThread(meta, [message], ids).items).toMatchObject([{ id: 'native-user', clientId: id }])
  const ambiguous = messagesToThread(meta, [message, message], ids).items
  expect(ambiguous).toHaveLength(2)
  expect(ambiguous.some(item => item.clientId === id)).toBe(false)
})

it('applies the master switch before thread overrides and preserves preferences across restarts', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await service.request('translation.configure', 'codex', config, true)
  await service.request('translation.toggle', 'codex', { ...scope, enabled: true }, false)
  await service.request('translation.toggle', 'pi', { ...scope, enabled: false }, false)
  await service.request('translation.skip', 'codex', { ...scope, skip: true }, false)
  await service.request('translation.configure', 'codex', { ...config, enabled: false }, true)
  const call = { id, threadId: scope.threadId, method: 'turn/start' }
  expect(service.prepare('codex', call, { input })).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, false))
    .toMatchObject({ active: false, enabled: false, override: true, skipNext: false })
  await service.request('translation.toggle', 'codex', { enabled: true }, true)
  expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ active: true })
  expect(await service.request('translation.read', 'pi', scope, false)).toMatchObject({ active: false })
})

it('uses Go subscription models and stable session headers without changing existing paid profiles', async () => {
  const paid = { ...config, baseUrl: OPENCODE_BASE }
  const go = { ...defaults, baseUrl: OPENCODE_GO_BASE, enabled: true }
  await service.request('translation.configure', 'codex', paid, true)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({ baseUrl: OPENCODE_BASE })
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ id: 'hy4' }] }))
    .mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  expect(await service.request('translation.models', 'codex', go, true)).toEqual(['hy4'])
  expect(fetch.mock.calls[0]![0]).toBe('https://opencode.ai/inference/go/v1/models')
  await service.request('translation.configure', 'codex', go, true)
  for (const [i, threadId] of ['one', 'one', 'two'].entries()) {
    await service.prepare('codex', { method: 'turn/start', threadId, id: String(i) }, { input: [{ type: 'text', text: '检查' }] })
  }
  const sessions = fetch.mock.calls.slice(1).map(([url, opts]) => {
    expect(url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer test-key')
    return opts.headers['x-opencode-session']
  })
  expect(sessions[0]).toMatch(/^ses_[a-f0-9]{32}$/)
  expect(sessions[0]).toBe(sessions[1])
  expect(sessions[2]).not.toBe(sessions[1])
  expect(configuration({ ...go, baseUrl: OPENCODE_GO_BASE + '/other' }, paid).apiKey).toBeUndefined()
})

it('explains a 402, never switches billing automatically, and retries just this message with its image intact', async () => {
  await service.request('translation.configure', 'codex', { ...config, baseUrl: OPENCODE_BASE }, true)
  const fetch = vi.fn().mockImplementation(async () => new Response('private billing data', { status: 402 }))
  vi.stubGlobal('fetch', fetch)
  const { host, replies } = harness('codex')
  host.handleClientMessage(1, send)
  await vi.waitFor(() => expect(replies).toHaveLength(1))
  expect(replies[0]).toMatchObject({ error: { message: expect.stringContaining('OpenCode Go'), data: { code: 'translation_failed' } } })
  expect(JSON.stringify(replies[0])).not.toContain('private billing data')
  expect(fetch).toHaveBeenCalledOnce()
  expect(host.sent).toHaveLength(0)
  host.handleClientMessage(1, { ...send, id: 2, params: { ...send.params, qingcodeSkipTranslation: true } })
  expect(host.sent).toHaveLength(1)
  expect(host.sent[0]!.params).toEqual(send.params)
  expect(fetch).toHaveBeenCalledOnce()
  host.handleClientMessage(1, { ...send, id: 3, params: { ...send.params, clientUserMessageId: 'next' } })
  await vi.waitFor(() => expect(replies).toHaveLength(2))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(host.sent).toHaveLength(1)
})
