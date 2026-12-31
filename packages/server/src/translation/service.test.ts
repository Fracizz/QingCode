import { asyncQuestionId, AUTO_TRANSLATION_LANGUAGE, encodeAsyncQuestionReply, OPENCODE_BASE, OPENCODE_GO_BASE, OUTGOING_TRANSLATION_METHOD, parseAsyncQuestionReply, QUESTION_TRANSLATION_METHOD } from '@qn/protocol'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { addOptimisticUser, applyNotification, applyServerRequest, emptyState } from '../../../codex-client/src/conversation'
import { itemViewFromRaw, userItemFromInput } from '../../../codex-client/src/conversationItems'
import { findChatMessages } from '../../../codex-client/src/chatFind'
import { USER_INPUT_METHOD } from '../../../codex-client/src/userInput'
import { JsonRpcAgentHost } from '../agentHost'
import { messagesToThread, parsePiSteer } from '../pi/history'
import { asRecord, type Json } from '../agentV2'
import { saveJson, scopeKey } from './history'
import { TranslationService } from './service'
import { configuration, defaults } from './provider'
import { messageBody, protect } from './text'

let root: string
let service: TranslationService
const id = '19503c34-9026-4545-8319-45ca33fa8737'
const scope = { threadId: 'thread', agent: 'codex' }
const input = [{ type: 'text', text: '检查文件 src/index.ts', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,abc' }]
const send = { id: 1, method: 'turn/start', params: { threadId: scope.threadId, clientUserMessageId: id, input } }
const config = { ...defaults, model: 'test-model', language: 'English', enabled: true, apiKey: 'test-key' }
const messages: string[] = []
const reply = (content: string, usage: Record<string, unknown> = {}) => Response.json({
  choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 20, ...usage },
})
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
  const notes: Json[] = []
  const replies: unknown[] = []
  const host = new TestHost({
    translation: service, log: vi.fn(), broadcastEvt: vi.fn(), broadcastRecv: (_, note) => notes.push(note),
    send(_, frame) { if (frame.t === 'codex.recv') replies.push(frame.msg) },
  }, agent, agent)
  return { host, replies, notes }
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
    const { host, replies, notes } = harness(agent)
    const quote = { type: 'text', text: '> Earlier context', text_elements: [] }
    const request = { ...send, params: { ...send.params, input: [quote, ...input] } }
    host.handleClientMessage(1, request)
    host.handleClientMessage(2, { ...request, id: 2 })
    expect(replies[0]).toMatchObject({ id: 2, error: { data: { code: 'delivery_unconfirmed' } } })
    await vi.waitFor(() => expect(host.sent).toHaveLength(1))
    expect(messages).toHaveLength(1)
    expect(messages[0]).not.toContain('src/index.ts')
    expect(messages[0]).not.toContain('base64')
    expect(messages[0]).not.toContain(quote.text)
    expect(JSON.parse(messages[0]!).messages).toEqual([
      { role: 'system', content: expect.any(String) }, { role: 'user', content: expect.any(String) },
    ])
    const text = 'Check file src/index.ts'
    const content = [quote, { type: 'text', text }, input[1]]
    expect(host.sent[0]).toMatchObject({ params: { clientUserMessageId: id, input: content } })
    expect(notes.at(-1)).toEqual({ method: OUTGOING_TRANSLATION_METHOD, params: {
      threadId: scope.threadId, clientUserMessageId: id, startedAt: null,
      translation: { text: `${quote.text}\n${text}`, language: config.language, model: config.model },
    } })
    const native = agent === 'claude' ? id : 'native'
    const item = { type: 'userMessage', id: native, clientId: id, content }
    const params = { threadId: 'thread', turnId: 'turn', item }
    host.receive({ method: 'item/started', params })
    host.receive({ id: host.sent[0]!.id, result: { turn: { id: 'turn', items: [item] } } })
    const view = itemViewFromRaw(item, 0, false)
    expect(view).toMatchObject({ text: `${quote.text}\n${input[0]!.text}`, translation: { text: `${quote.text}\n${text}` } })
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

it.each(['turn/start', 'turn/steer'])('translates only typed asynchronous answers before %s and updates the pending bubble', async method => {
  await service.request('translation.configure', 'codex', config, true)
  const { host, notes } = harness('codex')
  const answers = [
    { questionItemId: asyncQuestionId('question', 0), question: 'Which nodes should be updated?', answer: '都更新' },
    { questionItemId: asyncQuestionId('question', 1), question: 'What should be updated?', answer: '仅更新程序' },
    { questionItemId: asyncQuestionId('other', 0), question: 'An unloaded question', answer: '保持原样' },
  ]
  const questions = { type: 'agentMessage', id: 'question', questions: [
    { title: answers[0]!.question }, { title: answers[1]!.question, options: ['仅更新程序'] },
  ] }
  if (method === 'turn/start') {
    service.response('codex', { method: 'thread/read', threadId: scope.threadId }, {
      thread: { id: scope.threadId, turns: [{ id: 'previous', items: [questions] }] },
    })
  } else {
    host.receive({ method: 'item/completed', params: { threadId: scope.threadId, turnId: 'turn', item: questions } })
  }

  let finish!: (response: Response) => void
  const fetch = vi.fn((_url: string, request: RequestInit) => {
    expect(JSON.parse(request.body as string).messages[1].content).toBe(JSON.stringify({ A0: '都更新' }))
    return new Promise<Response>(resolve => { finish = resolve })
  })
  vi.stubGlobal('fetch', fetch)
  const input = [{ type: 'text' as const, text: encodeAsyncQuestionReply(answers), text_elements: [] }]
  host.handleClientMessage(1, { id: 1, method, params: { threadId: scope.threadId, clientUserMessageId: id, input } })
  const update = (state: ReturnType<typeof emptyState>) => applyNotification(state, notes.at(-1) as Parameters<typeof applyNotification>[1])
  const initial = addOptimisticUser(emptyState(), scope.threadId, userItemFromInput(id, input))
  const translating = update(initial)
  expect(translating.threads.thread?.items[0]).toMatchObject({ pending: true, translatingSince: expect.any(Number) })
  expect(host.sent).toHaveLength(0)

  finish(reply(JSON.stringify({ A0: 'Update both' })))
  await vi.waitFor(() => expect(host.sent).toHaveLength(1))
  const submitted = [{ ...answers[0]!, answer: 'Update both' }, ...answers.slice(1)]
  const sentInput = asRecord(host.sent[0]!.params)?.input as typeof input
  expect(parseAsyncQuestionReply(sentInput[0]!.text)).toEqual(submitted)
  expect(fetch).toHaveBeenCalledOnce()
  const ready = update(translating)
  expect(ready.threads.thread?.items[0]).toMatchObject({
    pending: true, translatingSince: undefined, answeredQuestions: answers,
    translation: { answeredQuestions: submitted, text: expect.stringContaining('Update both') },
  })

  const item = { type: 'userMessage', id: 'native-user', clientId: id, content: sentInput }
  host.receive({ method: 'item/completed', params: { threadId: scope.threadId, turnId: 'turn', item } })
  const confirmed = update(ready)
  expect(confirmed.threads.thread?.items).toMatchObject([{ id, answeredQuestions: answers,
    translation: { answeredQuestions: submitted, text: expect.stringContaining('Update both') } }])
  expect(confirmed.threads.thread?.items[0]).not.toHaveProperty('pending')
})

it('keeps translation off by default and bypasses controls, quotes and literal blocks', () => {
  const { host } = harness('codex')
  host.handleClientMessage(1, send)
  expect(host.sent[0]).toMatchObject({ params: send.params })
  expect(messageBody([{ type: 'text', text: '/compact 用户' }])).toBeUndefined()
  expect(messageBody([input[1]])).toBeUndefined()
  expect(messageBody([{ type: 'text', text: '> 引用内容' }, ...input])?.body).toBe(input[0]!.text)
  expect(protect('先运行 pnpm test 检查 src/index.ts', 'English')!.masked).not.toMatch(/pnpm|test|src|index/)
  expect(protect('English only', 'English')).toBeUndefined()
  expect(protect('> 引用内容\n' + String.fromCharCode(96).repeat(3) + '脚本', 'English')).toBeUndefined()
  const masked = protect('不要改「继续」按钮和 https://example.org', 'English')!
  expect(masked.masked).not.toContain('继续')
  expect(() => masked.restore('Bad')).toThrow()
  expect(masked.restore(masked.masked)).toBe('不要改「继续」按钮和 https://example.org')
})

it.each([
  ['codex', 'turn/start'],
  ['claude', 'turn/start'],
  ['pi', 'turn/steer'],
])('%s translates skill prompts with prose next to a numeric URL parameter on %s', async (agent, method) => {
  await service.request('translation.configure', agent, config, true)
  const { host } = harness(agent)
  const skill = { type: 'skill', name: 'build-check', path: '/skills/build-check/SKILL.md' }
  const url = 'https://ci.example.test/jobs?record_id=5485'
  const original = `/build-check 分析${url}卡住了`
  const sent = `/build-check Investigate why ${url} is stuck`
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const text = JSON.parse(String(init.body)).messages[1].content as string
    expect(text).not.toMatch(/build-check|ci\.example|5485/)
    expect(text).toContain('分析')
    expect(text).toContain('卡住了')
    return reply(text.replace('分析', 'Investigate why ').replace('卡住了', ' is stuck'))
  })
  vi.stubGlobal('fetch', fetch)
  const input = [skill, { type: 'text', text: original, text_elements: [] }]
  const params = { ...send.params, expectedTurnId: 'turn', input }
  const content = [skill, { ...input[1], text: sent }]
  host.handleClientMessage(1, { ...send, method, params })
  await vi.waitFor(() => expect(host.sent).toHaveLength(1))
  expect(host.sent[0]).toMatchObject({ method, params: { ...params, input: content } })
  expect(fetch).toHaveBeenCalledOnce()
  const item = { type: 'userMessage', id: 'native', clientId: id, content }
  host.receive({ method: 'item/completed', params: { threadId: scope.threadId, turnId: 'turn', item } })
  expect(itemViewFromRaw(item, 0, false)).toMatchObject({ text: original, translation: { text: sent } })
})

it('keeps standalone skills and commands out of the provider request', () => {
  const skill = { type: 'skill', name: 'build-check', path: '/skills/build-check/SKILL.md' }
  expect(messageBody([skill, { type: 'text', text: '/compact 清理 /build-check' }])).toBeUndefined()
  const invocation = messageBody([skill, { type: 'text', text: '/build-check' }])!
  expect(protect(invocation.body, AUTO_TRANSLATION_LANGUAGE, invocation.skillNames)).toBeUndefined()
})

it('preserves explicitly delimited and internationalized URLs', () => {
  const urls = [
    '<https://ci.example.test/jobs?record_id=5485历史>',
    '[历史](https://ci.example.test/jobs?record_id=5485历史)',
    'https://ci.example.test/search?q=中文',
    'https://例子.测试/文档',
  ]
  for (const url of urls) {
    const masked = protect(`查看 ${url}`, 'English')!
    expect(masked.masked).not.toContain('https://')
    expect(masked.restore(masked.masked.replace('查看', 'Review'))).toBe(`Review ${url}`)
  }
})

it('defaults to automatic Chinese and English and keeps a saved fixed target across restarts', async () => {
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({
    enabled: false, language: AUTO_TRANSLATION_LANGUAGE, supportsAutomaticLanguage: true,
  })
  await service.request('translation.configure', 'codex', config, true)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({ language: 'English' })
})

it.each([
  ['检查', 'Check'],
  ['Check', '检查'],
  ['  Vérifiez', '  Vérifiez'],
])('uses automatic language detection for %s while protecting literals', async (original, translated) => {
  await service.request('translation.configure', 'codex', { ...config, language: AUTO_TRANSLATION_LANGUAGE }, true)
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const [system, user] = JSON.parse(String(init.body)).messages
    expect(system.content).toContain('Translate Chinese to English and English to Simplified Chinese')
    expect(system.content).toContain('return the text unchanged')
    expect(user.content).not.toContain('src/index.ts')
    return reply(user.content.replace(original, translated))
  })
  vi.stubGlobal('fetch', fetch)
  const params = { input: [{ type: 'text', text: `${original} src/index.ts` }] }
  const result = await service.prepare('codex', { method: 'turn/start', threadId: scope.threadId, id }, params)
  expect(result?.input).toEqual([{ type: 'text', text: `${translated} src/index.ts` }])
  expect(fetch).toHaveBeenCalledOnce()
  if (translated === original) expect(result).toBe(params)
})

it('tests a fixed Chinese target with an English sample', async () => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const [system, user] = JSON.parse(String(init.body)).messages
    expect(system.content).toContain('to Simplified Chinese')
    expect(user.content).toContain('Check the login page')
    return reply('检查登录页面')
  })
  vi.stubGlobal('fetch', fetch)
  await expect(service.request('translation.test', 'codex', { ...config, language: 'Simplified Chinese' }, true)).resolves.toBe('检查登录页面')
  expect(fetch).toHaveBeenCalledOnce()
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
  const { host, replies, notes } = harness('codex')
  host.handleClientMessage(1, send)
  host.handleClientMessage(2, { ...send, id: 3, params: { ...send.params, clientUserMessageId: 'second' } })
  expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ pending: true })
  if (action === 'cancel') await service.request('translation.cancel', 'codex', scope, false)
  else await service.request('translation.configure', 'codex', { ...config, enabled: false }, true)
  await vi.waitFor(() => expect(replies).toHaveLength(2))
  expect(host.sent).toEqual([])
  expect(notes).toEqual([
    { method: OUTGOING_TRANSLATION_METHOD, params: { threadId: scope.threadId, clientUserMessageId: id, startedAt: expect.any(Number), timeoutMs: 12_000 } },
    { method: OUTGOING_TRANSLATION_METHOD, params: { threadId: scope.threadId, clientUserMessageId: id, startedAt: null } },
  ])
})

it('uses the workspace catalog and never reuses a saved key for a different service', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'm' }, { id: 'm-free' }, { id: 'image', modalities: { output: ['image'] } }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await service.request('translation.models', 'codex', { ...defaults, baseUrl: OPENCODE_BASE }, true)).toEqual(['m'])
  expect(fetch).toHaveBeenCalledWith('https://opencode.ai/inference/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer test-key' } }))
  await expect(service.request('translation.configure', 'codex', defaults, false)).rejects.toThrow()
  expect(configuration({ ...config, apiKey: undefined, baseUrl: 'https://example.com/v1' }, config).apiKey).toBeUndefined()
})

it('ignores the reply language option saved by previous versions', async () => {
  const dir = path.join(root, 'translation')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ config: { ...config, replyChinese: true } }))
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).not.toHaveProperty('replyChinese')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply('Check')))
  const params = { input: [{ type: 'text', text: '检查' }] }
  const result = await service.prepare('codex', { method: 'turn/start', threadId: 'thread', id }, params)
  expect(result?.input).toEqual([{ type: 'text', text: 'Check' }])
})

it('matches repeated prompts by identity and inherits confirmed rows in a fork only', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  const text = 'Check'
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
  const onProgress = vi.fn()
  expect(service.prepare('codex', call, params, false, onProgress)).toBeUndefined()
  expect(onProgress).not.toHaveBeenCalled()
  await service.request('translation.skip', 'codex', { ...scope, skip: true }, false)
  await service.request('translation.skip', 'codex', { ...scope, skip: false }, false)
  const result = await service.prepare('codex', call, params)
  expect(fetch).toHaveBeenCalledOnce()
  const item = { type: 'userMessage', id: 'native', clientId: 'item', content: result!.input }
  service.history.notification('codex', { method: 'item/completed', params: { threadId: 'thread', item } })
  await service.request('translation.clear', 'codex', scope, true)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ active: false, configured: false, hasKey: false })
  expect(service.history.search('codex', 'thread', 'Check')).toBe('检查')
  service.history.notification('codex', { method: 'thread/deleted', params: { threadId: 'thread' } })
  expect(service.history.search('codex', 'thread', 'Check')).toBeUndefined()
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
  const { host, notes } = harness('codex')
  const command = { ...send, params: { ...send.params, input: [{ type: 'text', text: '检查' }] } }
  host.handleClientMessage(1, command)
  host.detach(1)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(host.sent).toHaveLength(0)
  expect(notes.at(-1)?.params).not.toHaveProperty('translation')
  host.handleClientMessage(2, command)
  await vi.waitFor(() => expect(host.sent).toHaveLength(1))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(notes.at(-1)?.params).toMatchObject({ startedAt: null, translation: { text: 'Check' } })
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
  const go = { ...defaults, model: 'test-model', enabled: true }
  await service.request('translation.configure', 'codex', paid, true)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({ baseUrl: OPENCODE_BASE })
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ id: 'test-model' }] }))
    .mockImplementation(async () => reply('Check'))
  vi.stubGlobal('fetch', fetch)
  expect(await service.request('translation.models', 'codex', go, true)).toEqual(['test-model'])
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

it('persists reported charges and Go allowance separately, including a test before setup', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply('Check', { cost: 0, opencode: { billing_source: 'go', allowance: 0.012, list_cost: 0.025 } }))
    .mockResolvedValueOnce(reply('Check', { cost: 0.003, opencode: { billing_source: 'balance' } }))
    .mockResolvedValueOnce(reply('Check', { cost: 0.0012 }))
    .mockResolvedValueOnce(reply('', { cost: 0.002 }))
  vi.stubGlobal('fetch', fetch)
  await expect(service.request('translation.test', 'codex', config, true)).resolves.toBe('Check')
  expect(JSON.parse(fs.readFileSync(path.join(root, 'translation', 'settings.json'), 'utf8'))).not.toHaveProperty('config')
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({
    configured: false, hasKey: false, requests: 1, billing: { chargedUsd: 0, goAllowanceUsd: 0.012, unreportedRequests: 0 },
  })
  await service.request('translation.test', 'codex', config, true)
  await service.request('translation.configure', 'codex', { ...config, baseUrl: OPENCODE_BASE }, true)
  const call = { method: 'turn/start', threadId: 'thread', id }
  const params = { input: [{ type: 'text', text: '检查' }] }
  await service.prepare('codex', call, params)
  await service.prepare('codex', call, params)
  await expect(service.prepare('codex', { ...call, id: 'empty-translation' }, params)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(4)
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({
    requests: 4, tokens: 80,
    billing: { chargedUsd: expect.closeTo(0.0062, 9), goAllowanceUsd: 0.012, unreportedRequests: 0 },
  })
})

it('marks legacy, unreported and estimated costs as missing and clears the counters', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const file = path.join(root, 'translation', 'settings.json')
  fs.writeFileSync(file, JSON.stringify({ config, requests: 2, tokens: 40 }))
  service = new TranslationService(root)
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(reply('Check'))
    .mockResolvedValueOnce(reply('Check', { cost: 100, opencode: { estimated: true } }))
    .mockResolvedValueOnce(reply('Check', { cost: 500 })))
  await service.request('translation.test', 'codex', config, true)
  await service.request('translation.test', 'codex', config, true)
  await service.request('translation.test', 'codex', { ...config, baseUrl: 'https://example.com/v1' }, true)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({
    requests: 5, billing: { chargedUsd: 0, goAllowanceUsd: 0, unreportedRequests: 5 },
  })
  expect(await service.request('translation.clear', 'codex', scope, true)).toMatchObject({
    requests: 0, billing: { chargedUsd: 0, goAllowanceUsd: 0, unreportedRequests: 0 },
  })
})

it('does not restore cleared counters from a test response already in flight', async () => {
  let resolve!: (value: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  vi.stubGlobal('fetch', vi.fn().mockReturnValue(pending))
  const testing = service.request('translation.test', 'codex', config, true)
  await service.request('translation.clear', 'codex', scope, true)
  resolve(reply('Check', { cost: 0.01 }))
  await expect(testing).resolves.toBe('Check')
  expect(fs.existsSync(path.join(root, 'translation', 'settings.json'))).toBe(false)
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

it.each(['codex', 'claude', 'pi'])('%s translates only a completed final reply and restores it without another request', async agent => {
  await service.request('translation.configure', agent, { ...config, translateReplies: true }, true)
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body))
    expect(body.messages[0].content).toContain('Simplified Chinese')
    expect(body.messages[1].content).not.toMatch(/secret|progress/)
    return reply(body.messages[1].content.replace('Check', '检查'))
  })
  vi.stubGlobal('fetch', fetch)
  const { host, notes } = harness(agent)
  const threadId = 'thread'
  const turnId = 'turn'
  const item = { type: 'agentMessage', id: 'answer', text: 'Check `secret`' }
  const progress = { type: 'agentMessage', id: 'progress', text: 'In progress' }
  for (const entry of [progress, item]) {
    host.receive({ method: 'item/completed', params: { threadId, turnId, item: entry } })
  }
  expect(fetch).not.toHaveBeenCalled()
  const turn = { id: turnId, status: 'completed', items: agent === 'codex' ? [] : [progress, item] }
  host.receive({ method: 'turn/completed', params: { threadId, turn } })
  host.receive({ method: 'turn/completed', params: { threadId, turn } })
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ params: { status: 'ready', translation: '检查 `secret`' } }))
  expect(notes.filter(n => asRecord(n.params)?.status === 'pending')).toHaveLength(1)
  const state = notes.reduce<ReturnType<typeof emptyState>>((state, note) => applyNotification(state, note as Parameters<typeof applyNotification>[1]), emptyState())
  const thread = state.threads[threadId]!
  expect(thread.status).toBe('idle')
  expect(thread.items.at(-1)).toMatchObject({ text: item.text, replyTranslation: '检查 `secret`' })
  expect(findChatMessages(thread.items, '检查')).toEqual(['answer'])
  expect(findChatMessages(thread.items, 'Check')).toEqual(['answer'])
  expect(host.sent).toEqual([])
  expect(await service.request('translation.read', agent, scope, false)).toMatchObject({ requests: 1, tokens: 20 })
  service = new TranslationService(root)
  const saved = { ...item, id: agent === 'codex' ? item.id : 'native' }
  const read = { data: [{ id: agent === 'codex' ? turnId : 'native-turn', items: [saved] }] }
  service.response(agent, { method: 'thread/turns/list', threadId }, read)
  expect(itemViewFromRaw(saved, 0, false)).toMatchObject({ text: item.text, replyTranslation: '检查 `secret`' })
  expect(fetch).toHaveBeenCalledOnce()
})

it.each(['codex', 'claude', 'pi'])('%s broadcasts the original question immediately and replays its display translation', async agent => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body))
    expect(messages[1].content).not.toMatch(/private|README\.md/)
    const fields = JSON.parse(messages[1].content) as Record<string, string>
    for (const [id, value] of Object.entries(fields)) fields[id] = value.replace('Which file?', '哪个文件？').replace('Open', '打开')
    return reply(JSON.stringify(fields))
  })
  vi.stubGlobal('fetch', fetch)
  const { host, notes, replies } = harness(agent)
  const params = { threadId: 'thread', itemId: 'ask', turnId: 'turn', questions: [
    { id: 'q', question: 'Which file?', options: [{ label: 'Open README.md' }] },
    { id: 'secret', question: 'private prompt', isSecret: true, prefill: 'private value' },
  ] }
  await service.request('translation.configure', agent, config, true)
  host.receive({ id: 1, method: USER_INPUT_METHOD, params })
  expect(fetch).not.toHaveBeenCalled()
  await service.request('translation.configure', agent, { ...config, translateReplies: true }, true)
  host.receive({ id: 2, method: USER_INPUT_METHOD, params })
  const request = notes.at(-1)!
  expect(request).toMatchObject({ method: USER_INPUT_METHOD, params })
  expect(request.params).not.toHaveProperty('qingcodeQuestionTranslation')
  const translation = [['Which file?', '哪个文件？'], ['Open README.md', '打开 README.md']]
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ method: QUESTION_TRANSLATION_METHOD,
    params: { requestId: request.id, itemId: 'ask', translation } }))
  expect(fetch).toHaveBeenCalledOnce()
  let state = applyServerRequest(emptyState(), request as Parameters<typeof applyServerRequest>[1])
  state = applyNotification(state, notes.at(-1) as Parameters<typeof applyNotification>[1])
  expect(state.threads.thread?.pendingApprovals[0]).toMatchObject({ questions: [{ question: 'Which file?' }, { isSecret: true }], questionTranslation: translation })
  const through = host.lastSeq
  host.attach(4, through)
  expect(replies.at(-1)).toMatchObject({ id: request.id, params: { qingcodeQuestionTranslation: translation } })
  expect(host.replayPage({ sinceSeq: through }).events.at(-1)?.msg).toMatchObject({ id: request.id, params: { qingcodeQuestionTranslation: translation } })
  expect(host.sent).toEqual([])
})

it.each([false, true])('restores a Codex asynchronous question translation (full turn only = %s)', async turnOnly => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const fields = JSON.parse(JSON.parse(String(init.body)).messages[1].content)
    return reply(JSON.stringify({ ...fields, QC0: '选哪个仓库？', QC1: '所有仓库' }))
  })
  vi.stubGlobal('fetch', fetch)
  await service.request('translation.configure', 'codex', { ...config, translateReplies: true }, true)
  const { host, notes } = harness('codex')
  const item = { type: 'agentMessage', id: 'ask', text: '', questions: [{ title: 'Which repo?', options: ['All repos'] }] }
  const params = { threadId: 'thread', turnId: 'turn', item }
  if (!turnOnly) host.receive({ method: 'item/completed', params })
  host.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', items: [item], status: 'completed' } } })
  const translation = [['Which repo?', '选哪个仓库？'], ['All repos', '所有仓库']]
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ method: QUESTION_TRANSLATION_METHOD, params: { translation } }))
  const state = notes.reduce<ReturnType<typeof emptyState>>((state, note) => applyNotification(state, note as Parameters<typeof applyNotification>[1]), emptyState())
  expect(state.threads.thread?.items[0]).toMatchObject({ questionTranslation: translation, asyncQuestions: [{ question: 'Which repo?' }] })
  service = new TranslationService(root)
  const fromHistory = { ...item }
  service.response('codex', { method: 'thread/turns/list', threadId: 'thread' }, { data: [{ id: 'turn', items: [fromHistory] }] })
  expect(itemViewFromRaw(fromHistory, 0, false)).toMatchObject({ questionTranslation: translation })
  expect(fetch).toHaveBeenCalledOnce()
})

it('leaves the original question answerable when the translation provider returns invalid fields', async () => {
  const fetch = vi.fn(async () => reply('{"wrong":"无效"}'))
  vi.stubGlobal('fetch', fetch)
  await service.request('translation.configure', 'codex', { ...config, translateReplies: true }, true)
  const { host, notes } = harness('codex')
  host.receive({ id: 1, method: USER_INPUT_METHOD, params: { threadId: 'thread', questions: [{ id: 'q', question: 'Pick an option' }] } })
  await vi.waitFor(async () => expect(await service.request('translation.read', 'codex', scope, false)).toMatchObject({ requests: 1 }))
  expect(notes.map(note => note.method)).toEqual([USER_INPUT_METHOD])
})

it('keeps reply translation opt-in and leaves failures out of the Agent conversation', async () => {
  const fetch = vi.fn(async () => new Response('private', { status: 402 }))
  vi.stubGlobal('fetch', fetch)
  const { host, notes } = harness('codex')
  const finish = (text: string, status = 'completed') => host.receive({ method: 'turn/completed', params: {
    threadId: 'thread', turn: { id: 't', status, items: [{ type: 'agentMessage', id: 'answer', text }] },
  } })
  await service.request('translation.configure', 'codex', config, true)
  finish('Done')
  await service.request('translation.configure', 'codex', { ...config, translateReplies: true }, true)
  finish('已完成')
  finish('Done', 'interrupted')
  finish('`literal`')
  await service.request('translation.toggle', 'codex', { ...scope, enabled: false }, false)
  finish('Done')
  await service.request('translation.toggle', 'codex', { ...scope, enabled: true }, false)
  expect(fetch).not.toHaveBeenCalled()
  finish('Done')
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ params: { status: 'failed' } }))
  expect(JSON.stringify(notes)).not.toContain('private')
  expect(host.sent).toHaveLength(0)
  expect(fetch).toHaveBeenCalledOnce()
})

it('cancels a pending reply translation on disable without delaying the next submission', async () => {
  const profile = { ...config, translateReplies: true }
  await service.request('translation.configure', 'codex', profile, true)
  let signal!: AbortSignal
  vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise((_resolve, reject) => {
    signal = options.signal
    signal.addEventListener('abort', () => reject(new Error('cancelled')))
  })))
  const { host, notes } = harness('codex')
  const turn = { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'Finished' }] }
  host.receive({ method: 'turn/completed', params: { threadId: 'thread', turn } })
  host.handleClientMessage(1, { ...send, params: { ...send.params, input: [{ type: 'text', text: 'Next' }] } })
  expect(host.sent).toHaveLength(1)
  await service.request('translation.configure', 'codex', { ...profile, translateReplies: false }, true)
  expect(signal.aborted).toBe(true)
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ params: { status: 'unchanged' } }))
  expect(fs.existsSync(path.join(root, 'translation', 'messages'))).toBe(false)
})

it('persists agent selection across restarts and applies it before chat overrides in both directions', async () => {
  const { enabledAgents: _agents, ...legacy } = config
  await service.request('translation.configure', 'codex', legacy, true)
  expect(await service.request('translation.read', 'codex', scope, true))
    .toMatchObject({ enabledAgents: ['codex', 'claude', 'pi'], active: true })
  await service.request('translation.toggle', 'claude', { ...scope, enabled: true }, false)
  await service.request('translation.skip', 'claude', { ...scope, skip: true }, false)
  await service.request('translation.skip', 'pi', { ...scope, skip: true }, false)
  const selected = { ...config, translateReplies: true, enabledAgents: ['codex', 'pi'] }
  await service.request('translation.configure', 'codex', selected, true)
  expect(await service.request('translation.read', 'pi', scope, false)).toMatchObject({ active: true, skipNext: true })
  expect(await service.request('translation.read', 'claude', scope, false)).toMatchObject({ active: false, skipNext: false, override: true })
  service = new TranslationService(root)
  await service.request('translation.configure', 'codex', { ...legacy, translateReplies: true }, true)
  expect(await service.request('translation.read', 'claude', scope, false))
    .toMatchObject({ enabled: true, enabledAgents: ['codex', 'pi'], active: false, override: true })
  const fetch = vi.fn(async () => reply('完成'))
  vi.stubGlobal('fetch', fetch)
  const disabled = harness('claude')
  disabled.host.handleClientMessage(1, send)
  expect(disabled.host.sent[0]?.params).toEqual(send.params)
  const turn = { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'Finished' }] }
  const finish = { method: 'turn/completed', params: { threadId: 'thread', turn } }
  disabled.host.receive(finish)
  expect(fetch).not.toHaveBeenCalled()
  const enabled = harness('pi')
  enabled.host.receive(finish)
  await vi.waitFor(() => expect(enabled.notes.at(-1)).toMatchObject({ params: { translation: '完成' } }))
  expect(fetch).toHaveBeenCalledOnce()
  await service.request('translation.configure', 'codex', { ...selected, enabledAgents: [] }, true)
  expect(await service.request('translation.read', 'pi', scope, false)).toMatchObject({ active: false, enabled: true })
  await service.request('translation.configure', 'codex', config, true)
  expect(await service.request('translation.read', 'claude', scope, false)).toMatchObject({ active: true, override: true })
})

it('disabling one agent only cancels its own in-flight sends and replies', async () => {
  const profile = { ...config, translateReplies: true }
  await service.request('translation.configure', 'codex', profile, true)
  const signals: AbortSignal[] = []
  vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise((_resolve, reject) => {
    const signal: AbortSignal = options.signal
    signals.push(signal)
    signal.addEventListener('abort', () => reject(new Error('cancelled')))
  })))
  const agents = ['codex', 'claude']
  const hosts = agents.map(harness)
  for (const { host } of hosts) {
    host.handleClientMessage(1, send)
    const turn = { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'Done' }] }
    host.receive({ method: 'turn/completed', params: { threadId: 'another', turn } })
  }
  await service.request('translation.configure', 'codex', { ...profile, enabledAgents: ['claude'] }, true)
  expect(signals.map(signal => signal.aborted)).toEqual([true, true, false, false])
  await service.request('translation.configure', 'codex', { ...profile, enabled: false }, true)
  expect(signals.every(signal => signal.aborted)).toBe(true)
  await vi.waitFor(() => expect(hosts.map(h => h.replies.length)).toEqual([1, 1]))
  expect(hosts.flatMap(h => h.host.sent)).toEqual([])
})

async function openingChat(agent: string, keepTitleLanguage = true) {
  await service.request('translation.configure', agent, { ...config, keepTitleLanguage }, true)
  const { host, notes, replies } = harness(agent)
  const request = (method: string, result: Json, params: Json = {}) => {
    host.handleClientMessage(1, { id: host.sent.length + 10, method, params })
    host.receive({ id: host.sent.at(-1)!.id, result })
    return asRecord(replies.at(-1))!.result
  }
  request('thread/start', { thread: { id: 'thread', name: null, preview: '' } })
  host.handleClientMessage(1, { ...send, params: { ...send.params, input: [{ type: 'text', text: '检查登录页面' }] } })
  await vi.waitFor(() => expect(host.sent).toHaveLength(2))
  host.receive({ id: host.sent[1]!.id, result: { turn: { id: 't', items: [
    { type: 'userMessage', id: 'opening', clientId: id, content: [{ type: 'text', text: 'Check the login page' }] },
  ] } } })
  const list = (name: string | null, preview = 'Check the login page') =>
    request('thread/list', { data: [{ id: 'thread', name, preview }] })
  return { host, notes, list, request }
}

it('uses the first delivered user message after a Codex turn fails before recording its input', async () => {
  await service.request('translation.configure', 'codex', config, true)
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the draft')).mockResolvedValueOnce(reply('Check the login page'))
  vi.stubGlobal('fetch', fetch)
  const { host, replies } = harness('codex')
  host.handleClientMessage(1, { id: 10, method: 'thread/start' })
  host.receive({ id: host.sent[0]!.id, result: { thread: { id: 'thread', preview: '' } } })
  host.handleClientMessage(1, { ...send, params: { ...send.params, input: [{ type: 'text', text: '检查草稿' }] } })
  await vi.waitFor(() => expect(host.sent).toHaveLength(2))
  const failed = { id: 'failed', items: [] }
  host.receive({ id: host.sent[1]!.id, result: { turn: { ...failed, status: 'inProgress' } } })
  host.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { ...failed, status: 'failed' } } })

  const clientId = '19503c34-9026-4545-8319-45ca33fa8738'
  host.handleClientMessage(1, { ...send, id: 2, params: {
    ...send.params, clientUserMessageId: clientId, input: [{ type: 'text', text: '检查登录页面' }],
  } })
  await vi.waitFor(() => expect(host.sent).toHaveLength(3))
  host.receive({ id: host.sent[2]!.id, result: { turn: { id: 'accepted', items: [] } } })
  host.receive({ method: 'item/completed', params: { threadId: 'thread', turnId: 'accepted', item: {
    type: 'userMessage', id: 'native', content: [{ type: 'text', text: 'Check the login page' }],
  } } })
  service = new TranslationService(root)
  const restored = harness('codex')
  restored.host.handleClientMessage(1, { id: 20, method: 'thread/list' })
  restored.host.receive({ id: restored.host.sent[0]!.id, result: {
    data: [{ id: 'thread', name: null, preview: '[image.png]Check the login page' }],
  } })
  expect(restored.replies.at(-1)).toMatchObject({ result: { data: [{ preview: '检查登录页面' }] } })
  expect(replies).toHaveLength(3)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('repairs a saved preview mapping when the native preview matches the first confirmed translation', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page'))
  vi.stubGlobal('fetch', fetch)
  await openingChat('codex')
  const file = path.join(root, 'translation', 'titles', scopeKey('codex', 'thread') + '.json')
  saveJson(file, { original: '检查草稿', sent: 'Check the draft' })
  service = new TranslationService(root)
  const data = { data: [{ id: 'thread', name: null, preview: '[image.png]Check the login page' }] }
  service.response('codex', { method: 'thread/list', threadId: '' }, data)
  expect(data.data[0]?.preview).toBe('检查登录页面')
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ original: '检查登录页面', sent: 'Check the login page' })
  expect(fetch).toHaveBeenCalledOnce()
})

it.each(['codex', 'claude', 'pi'])('%s restores the opening preview and translates a new generated title only once', async agent => {
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page')).mockResolvedValueOnce(reply('登录检查'))
  vi.stubGlobal('fetch', fetch)
  const { host, notes, list, request } = await openingChat(agent)
  expect(list(null)).toMatchObject({ data: [{ preview: '检查登录页面' }] })
  expect(fetch).toHaveBeenCalledOnce()
  const generated = 'Login review'
  const name = agent === 'claude' ? null : generated
  const field = name ? 'name' : 'preview'
  if (name) host.receive({ method: 'thread/name/updated', params: { threadId: 'thread', threadName: generated } })
  expect(list(name, generated)).toMatchObject({ data: [{ [field]: '检查登录页面' }] })
  expect(list(name, generated)).toMatchObject({ data: [{ [field]: '检查登录页面' }] })
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({
    method: 'thread/name/updated', params: { threadId: 'thread', threadName: '登录检查' },
  }))
  const body = JSON.parse(fetch.mock.calls[1]![1].body)
  expect(body.messages[0].content).toContain('title to Simplified Chinese')
  expect(body.messages[1].content).toBe(generated)
  expect(fetch.mock.calls[1]![1].body).not.toContain('检查登录页面')
  expect(list(name, generated)).toMatchObject({ data: [{ [field]: '登录检查' }] })
  expect(list('Custom title')).toMatchObject({ data: [{ name: 'Custom title' }] })
  service = new TranslationService(root)
  const data = { thread: { id: 'thread', name, preview: generated } }
  service.response(agent, { method: 'thread/resume', threadId: 'thread' }, data)
  expect(data.thread[field]).toBe('登录检查')
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(await service.request('translation.read', agent, scope, true)).toMatchObject({ requests: 2, translateReplies: false })
  request('thread/delete', {}, { threadId: 'thread' })
  expect(list(null)).toMatchObject({ data: [{ preview: 'Check the login page' }] })
})

it('defaults title translation on, preserves an explicit opt-out across upgrades and leaves native titles alone', async () => {
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({ keepTitleLanguage: true, enabled: false })
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page'))
  vi.stubGlobal('fetch', fetch)
  const { list } = await openingChat('codex', false)
  expect(list(null)).toMatchObject({ data: [{ preview: 'Check the login page' }] })
  expect(list('Login review')).toMatchObject({ data: [{ name: 'Login review' }] })
  service = new TranslationService(root)
  const { keepTitleLanguage: _, ...old } = config
  expect(await service.request('translation.configure', 'codex', old, true)).toMatchObject({ keepTitleLanguage: false })
  expect(fetch).toHaveBeenCalledOnce()
})

it.each(['rename', 'disable', 'delete'])('a late title cannot override %s', async action => {
  let finish!: (res: Response) => void
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page'))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', fetch)
  const { host, notes, list, request } = await openingChat('codex')
  list('Login review')
  if (action === 'rename') {
    host.handleClientMessage(1, { id: 30, method: 'thread/name/set', params: { threadId: 'thread', name: 'My title' } })
    host.receive({ method: 'thread/name/updated', params: { threadId: 'thread', threadName: 'My title' } })
    expect(notes.at(-1)).toMatchObject({ params: { threadName: 'My title' } })
    host.receive({ id: host.sent.at(-1)!.id, result: {} })
  } else if (action === 'disable') {
    await service.request('translation.toggle', 'codex', { ...scope, enabled: false }, false)
  } else request('thread/delete', {}, { threadId: 'thread' })
  expect(fetch.mock.calls[1]![1].signal.aborted).toBe(true)
  finish(reply('迟到的译文'))
  await new Promise(resolve => setImmediate(resolve))
  expect(JSON.stringify(notes)).not.toContain('迟到的译文')
  expect(list('My title')).toMatchObject({ data: [{ name: 'My title' }] })
})

it('does not submit old names, manual Claude titles, or a later turn after a skipped first message', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page')).mockResolvedValueOnce(reply('Follow up'))
  vi.stubGlobal('fetch', fetch)
  const { list } = await openingChat('claude')
  expect(list('My title')).toMatchObject({ data: [{ name: 'My title' }] })
  service = new TranslationService(root)
  const old = { data: [{ id: 'thread', preview: 'Old generated title' }] }
  service.response('claude', { method: 'thread/list', threadId: '' }, old)
  expect(old.data[0]?.preview).toBe('Old generated title')
  service.response('codex', { method: 'thread/start', threadId: '' }, { thread: { id: 'later' } })
  const call = { method: 'turn/start', threadId: 'later', id }
  service.prepare('codex', call, send.params, true)
  service.notification('codex', { method: 'item/completed', params: { threadId: 'later', turnId: 'first', item: {
    type: 'userMessage', id: 'first-item', clientId: id, content: input,
  } } }, vi.fn())
  await service.prepare('codex', { ...call, id: 'second' }, { input: [{ type: 'text', text: '继续' }] })
  service.notification('codex', { method: 'item/completed', params: { threadId: 'later', turnId: 'second', item: {
    type: 'userMessage', id: 'second-item', clientId: 'second', content: [{ type: 'text', text: 'Follow up' }],
  } } }, vi.fn())
  service.response('codex', { method: 'thread/list', threadId: '' }, { data: [{ id: 'later', name: 'Follow up topic' }] })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('uses an ambiguous prompt’s source language without resending it, and strips the language tag before delivery', async () => {
  await service.request('translation.configure', 'codex', { ...config, language: 'Japanese' }, true)
  const fetch = vi.fn().mockResolvedValueOnce(reply('[[source:fr]]\n接続を確認する')).mockResolvedValueOnce(reply('Vérification du réseau'))
  vi.stubGlobal('fetch', fetch)
  service.response('codex', { method: 'thread/start', threadId: '' }, { thread: { id: 'thread' } })
  const sent = await service.prepare('codex', { method: 'turn/start', threadId: 'thread', id },
    { input: [{ type: 'text', text: 'Vérifier la connexion' }] })
  expect(sent?.input).toEqual([{ type: 'text', text: '接続を確認する' }])
  const emit = vi.fn()
  service.notification('codex', { method: 'item/completed', params: { threadId: 'thread', turnId: 'first', item: {
    type: 'userMessage', id: 'opening', clientId: id, content: sent?.input,
  } } }, emit)
  service.notification('codex', { method: 'thread/name/updated', params: { threadId: 'thread', threadName: 'ネットワーク確認' } }, emit)
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ method: 'thread/name/updated',
    params: { threadId: 'thread', threadName: 'Vérification du réseau' } }))
  expect(fetch.mock.calls[1]![1].body).toContain('title to French')
  expect(fetch.mock.calls[1]![1].body).not.toContain('Vérifier la connexion')
})

it('keeps the original preview after a provider failure without retrying on refresh', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply('Check the login page')).mockResolvedValueOnce(new Response('', { status: 402 }))
  vi.stubGlobal('fetch', fetch)
  const { list } = await openingChat('pi')
  expect(list('Review login')).toMatchObject({ data: [{ name: '检查登录页面' }] })
  await new Promise(resolve => setImmediate(resolve))
  expect(list('Review login')).toMatchObject({ data: [{ name: '检查登录页面' }] })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each(['codex', 'claude', 'pi'])('%s waits for a manual reply request and reuses the result across clients', async agent => {
  const profile = { ...config, translateReplies: true, replyMode: 'manual' }
  await service.request('translation.configure', agent, profile, true)
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body))
    expect(body.messages[1].content).not.toContain('private')
    return reply(body.messages[1].content.replace('Check', '检查'))
  })
  vi.stubGlobal('fetch', fetch)
  const { threadId } = scope
  const { host } = harness(agent)
  const item = { type: 'agentMessage', id: 'answer', text: 'Check `private`' }
  const turn = { id: 'turn', items: [item], status: 'completed' }
  host.receive({ method: 'item/completed', params: { threadId, turnId: turn.id, item } })
  host.receive({ method: 'turn/completed', params: { threadId, turn } })
  service.response(agent, { method: 'thread/turns/list', threadId }, { data: [turn] })
  expect(fetch).not.toHaveBeenCalled()
  const params = { threadId, turnId: turn.id, itemId: item.id, text: item.text }
  const notes: Json[] = []
  const request = () => service.translateReply(agent, params, note => notes.push(note))
  expect(request()).toEqual({ accepted: true })
  request()
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ params: { status: 'ready', translation: '检查 `private`' } }))
  expect(notes).toHaveLength(2)
  service = new TranslationService(root)
  expect(await service.request('translation.read', agent, scope, false)).toMatchObject({ replyMode: 'manual' })
  const { replyMode: _mode, ...legacy } = profile
  expect(await service.request('translation.configure', agent, legacy, true)).toMatchObject({ replyMode: 'manual' })
  request()
  expect(notes).toHaveLength(3)
  expect(fetch).toHaveBeenCalledTimes(1)
  await service.request('translation.toggle', agent, { threadId, enabled: false }, false)
  expect(request).toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('lets placeholders move with the target grammar but still requires each exactly once', () => {
  const source = protect('把 `foo` 移到 `bar` 里', 'English')!
  const [foo, bar] = source.masked.match(/QC\w+_\d+/g)!
  expect(source.restore(`Into ${bar}, move ${foo}`)).toBe('Into `bar`, move `foo`')
  expect(() => source.restore(`Move ${foo}`)).toThrow()
  expect(() => source.restore(`Move ${foo} and ${foo} into ${bar}`)).toThrow()
  expect(() => source.restore(`Move ${foo} into ${bar} or ${foo.replace(/\d+$/, '2')}`)).toThrow()
})

it.each(['看 `a`2x 图', '参考“甲”3rd 版', '用 "x"4k 屏'])('keeps digits next to a literal intact in %s', text => {
  const source = protect(text, 'English')!
  expect(source.restore(source.masked)).toBe(text)
})

it.each([
  ['已更新 Claude Code 的配置，测试全部通过。', false],
  ['修复了 pull request 里的问题', false],
  ['登录 Check the page', true],
  ['已完成以下修改，请确认：Restart the daemon before you test', true],
  ['Check the login page', true],
])('translates %s to Chinese: %s', (text, eligible) => {
  expect(!!protect(text, 'Simplified Chinese')).toBe(eligible)
})

it.each(['claude', 'pi'])('restores identical replies from separate %s turns after a restart', async agent => {
  await service.request('translation.configure', agent, { ...config, translateReplies: true }, true)
  vi.stubGlobal('fetch', vi.fn(async () => reply('完成。')))
  const { host, notes } = harness(agent)
  const threadId = 'thread'
  const turn = (id: string) => ({ id, status: 'completed', items: [{ type: 'agentMessage', id: id + '-answer', text: 'All done.' }] })
  for (const count of [1, 2]) {
    host.receive({ method: 'turn/completed', params: { threadId, turn: turn('live' + count) } })
    await vi.waitFor(() => expect(notes.filter(n => asRecord(n.params)?.status === 'ready')).toHaveLength(count))
  }
  service = new TranslationService(root)
  const data = [turn('native1'), turn('native2')]
  service.response(agent, { method: 'thread/turns/list', threadId }, { data })
  for (const { items } of data) expect(items[0]).toMatchObject({ qingcodeReplyTranslation: '完成。' })
})

it.each([
  ['你好', '<think>A greeting.</think>\nHello', 'Hello'],
  ['删除 <think> 标签', 'Remove the <think> tag', 'Remove the <think> tag'],
  ['你好', '<think>Unfinished', undefined],
])('separates provider reasoning from the translation of %s', async (text, output, sent) => {
  await service.request('translation.configure', 'codex', config, true)
  vi.stubGlobal('fetch', vi.fn(async () => reply(output)))
  const result = service.prepare('codex', { method: 'turn/start', threadId: scope.threadId, id }, { input: [{ type: 'text', text }] })
  if (sent) expect((await result)?.input).toEqual([{ type: 'text', text: sent }])
  else await expect(result).rejects.toThrow()
})

it('waits longer for long replies, up to a limit', async () => {
  await service.request('translation.configure', 'codex', { ...config, translateReplies: true, replyMode: 'manual' }, true)
  vi.stubGlobal('fetch', vi.fn(async () => reply('完成')))
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    for (const [index, text] of ['Done', 'word '.repeat(1000), 'word '.repeat(10_000)].entries()) {
      service.translateReply('codex', { threadId: scope.threadId, turnId: 'turn', itemId: 'item' + index, text }, () => {})
    }
    expect(timeout.mock.calls).toEqual([[30_040], [80_000], [180_000]])
  } finally { timeout.mockRestore() }
})

it('reports a damaged profile until it is configured again', async () => {
  saveJson(path.join(root, 'translation', 'settings.json'), { config: 'damaged' })
  service = new TranslationService(root)
  expect(await service.request('translation.read', 'codex', scope, true)).toMatchObject({ broken: true, configured: false })
  await expect(service.prepare('codex', { method: 'turn/start', threadId: scope.threadId, id }, { input })).rejects.toThrow()
  expect(await service.request('translation.configure', 'codex', config, true)).not.toHaveProperty('broken')
})

it('translates replies and questions to the chosen language and keeps it when older clients save', async () => {
  const profile = { ...config, translateReplies: true, replyMode: 'manual', replyLanguage: 'English' }
  expect(await service.request('translation.configure', 'codex', config, true)).toMatchObject({ replyLanguage: 'Simplified Chinese' })
  expect(await service.request('translation.configure', 'codex', profile, true)).toMatchObject({ replyLanguage: 'English' })
  const { replyLanguage: _language, ...legacy } = profile
  expect(await service.request('translation.configure', 'codex', legacy, true)).toMatchObject({ replyLanguage: 'English' })
  for (const replyLanguage of ['', AUTO_TRANSLATION_LANGUAGE]) {
    await expect(service.request('translation.configure', 'codex', { ...profile, replyLanguage }, true)).rejects.toThrow()
  }
  const prompts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const [system, user] = JSON.parse(String(init.body)).messages
    prompts.push(system.content)
    return reply(user.content.replace('已完成', 'Done').replace('选择仓库', 'Pick a repo'))
  }))
  const notes: Json[] = []
  const params = { threadId: scope.threadId, turnId: 'turn', itemId: 'answer', text: '已完成' }
  service.translateReply('codex', params, note => notes.push(note))
  await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ params: { status: 'ready', translation: 'Done' } }))
  const publish = vi.fn()
  service.questionRequest('codex', { id: 1, method: USER_INPUT_METHOD, params: { threadId: scope.threadId, itemId: 'q',
    questions: [{ id: 'repo', header: '', question: '选择仓库', options: null }] } }, publish)
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith([['选择仓库', 'Pick a repo']]))
  for (const prompt of prompts) expect(prompt).toMatch(/to English\./)
  expect(service.translateReply('codex', { ...params, itemId: 'other', text: 'Already English' }, () => {})).toEqual({ accepted: false })
})

it('gives long outgoing messages more time and reports the limit', async () => {
  await service.request('translation.configure', 'codex', config, true)
  vi.stubGlobal('fetch', vi.fn(async () => reply('Check')))
  for (const [text, timeoutMs] of [['检查', 12_000], ['检查'.repeat(500), 14_000], ['检查'.repeat(5000), 24_000]] as const) {
    const progress = vi.fn()
    await service.prepare('codex', { method: 'turn/start', threadId: 't' + timeoutMs, id }, { input: [{ type: 'text', text }] }, false, progress)
    expect(progress).toHaveBeenNthCalledWith(1, expect.any(Number), undefined, timeoutMs)
  }
})
