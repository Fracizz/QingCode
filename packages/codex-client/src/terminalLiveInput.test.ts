import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalChatInputParams, TerminalChatReadResult, TerminalQueueParams, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import { createTerminalChat, terminalChatItems, terminalSubmittingId, type TerminalChatState } from './terminalChat'
import { canSendTerminalQueueItem } from './terminalQueue'

afterEach(() => vi.useRealTimers())

async function working(patch: Partial<TerminalChatReadResult> = {}, initial = '', historyKey?: string,
  queue?: (params: TerminalQueueParams) => Promise<TerminalQueueSnapshot>) {
  vi.useFakeTimers()
  const page: TerminalChatReadResult = {
    entries: [], after: 'start', writable: true, revision: '0', status: { state: 'working', source: 'hook' },
    deliveryCheck: true, queueTurn: 'original', steer: true, insert: true, ...patch,
  }
  const rule = '─'.repeat(50)
  let prompt = initial
  let seq = 1
  let body = ''
  let imageCount = 0
  let footer: string[] = []
  let state!: TerminalChatState
  const calls: string[] = []
  const input = async (params: TerminalChatInputParams) => {
    expect(params.revision).toBe(page.revision)
    calls.push(params.action)
    if (params.action === 'steer' || params.action === 'paste' || params.action === 'skill') {
      body = params.text!
      prompt += body.replaceAll('\n', '\n  ').replaceAll('\n  \n', '\n\n')
    }
    if (params.action === 'image') prompt += `[Image #${++imageCount}]`
    if (params.action === 'insert') {
      page.insertId = params.sendId
      // 中断后目标收回原轮的排队标识。
      page.queueTurn = undefined
    }
    if (params.action === 'clearRestoredPrompt') {
      expect(params.screenSeq).toBe(seq)
      page.insertId = undefined
    }
    if (params.action === 'submit') {
      prompt = ''
      if (calls[0] === 'steer') page.steerId = params.sendId
      else {
        page.submitted = params.sendId
        page.entries = [{ id: 'new', kind: 'user', text: body, imageCount }]
        page.after = 'sent'
      }
    }
    page.revision += '1'
    return { revision: page.revision, bodyDigest: 'digest' }
  }
  const chat = createTerminalChat({ read: async () => ({ ...page }), input, queue, screenSeq: () => seq },
    () => [rule, '❯ ' + prompt, rule, ...footer], (next) => { state = next }, { termId: 't', sessionId: 's' }, historyKey)
  chat.start()
  await vi.advanceTimersByTimeAsync(0)
  return { chat, page, calls, state: () => state, draft: (text: string) => { prompt = text; seq++ },
    footer: (lines: string[]) => { footer = lines; seq++ } }
}

it('没有原轮、完整游标或空提示符时不能引导或插入，旧目标不尝试发送', async () => {
  for (const params of [{ queueTurn: undefined }, { incompleteTail: true }, { after: undefined },
    { steer: undefined, insert: undefined }, { deliveryCheck: undefined }, { unavailable: true }] as const) {
    const { chat, calls } = await working(params)
    expect(await chat.steer?.('引导')).toBe(false)
    expect(await chat.insert?.('插入')).toBe(false)
    expect(calls).toEqual([])
    chat.dispose()
  }
  const { chat, calls, state } = await working({}, '手工草稿')
  expect(state()).toMatchObject({ canSteer: false, canInsert: false, canQueue: true })
  expect(await chat.insert?.('插入')).toBe(false)
  expect(calls).toEqual([])
  chat.dispose()
})

it('输入框短暂读不出时引导和插入保持可用，持续读不出才不可用', async () => {
  const { chat, state, footer } = await working()
  expect(state()).toMatchObject({ canSteer: true, canInsert: true })
  // CLI 重绘时输入框下方临时出现选择提示，这一帧读不出输入框。
  footer(['esc to cancel'])
  await vi.advanceTimersByTimeAsync(600)
  expect(state()).toMatchObject({ canSteer: true, canInsert: true })
  await vi.advanceTimersByTimeAsync(2000)
  expect(state()).toMatchObject({ canSteer: false, canInsert: false })
  footer([])
  await vi.advanceTimersByTimeAsync(600)
  expect(state()).toMatchObject({ canSteer: true, canInsert: true })
  chat.dispose()
})

it.each([true, false])('CLI 数秒后才处理引导的回车时继续等待，只写一次（最终入队：%s）', async (handled) => {
  const { chat, page, calls, state, draft } = await working()
  const result = chat.steer?.('补充')
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toEqual(['steer', 'submit'])
  // 回车已写入 PTY，但正文还留在输入框。
  draft('补充')
  await vi.advanceTimersByTimeAsync(8000)
  expect(state()).toMatchObject({ sending: true, error: null })
  draft('')
  if (handled) Object.assign(page, { after: 'queued', enqueueDigest: 'digest' })
  await vi.advanceTimersByTimeAsync(4000)
  expect(await result).toBe(handled)
  expect(calls).toEqual(['steer', 'submit'])
  chat.dispose()
})

it('引导直接开启新轮时必须同时核对新增正文和对应提交，不能仅凭相同正文清稿', async () => {
  const { chat, page, state, calls } = await working()
  expect(await chat.insert?.('大'.repeat(350_000))).toBe(false)
  const result = chat.steer?.('补充')
  await vi.advanceTimersByTimeAsync(200)
  page.entries = [{ id: 'new', kind: 'user', text: '补充' }]
  page.after = 'new'
  await vi.advanceTimersByTimeAsync(300)
  expect(state().sending).toBe(true)
  page.entries = []
  page.submitted = page.steerId
  page.steerId = undefined
  await vi.advanceTimersByTimeAsync(300)
  expect(await result).toBe(true)
  expect(state().delivery).toBe('verified')
  expect(calls).toEqual(['steer', 'submit'])
  chat.dispose()
})

it.each([true, false])('收到工具更新后复核轮次再引导，仍为原轮：%s', async (sameTurn) => {
  const { chat, page, calls } = await working()
  page.revision = 'tool-update'
  if (!sameTurn) page.queueTurn = 'another-turn'
  const result = chat.steer?.('补充')
  await vi.advanceTimersByTimeAsync(200)
  page.after = 'queued'
  page.enqueueDigest = 'digest'
  await vi.advanceTimersByTimeAsync(350)
  expect(await result).toBe(sameTurn)
  expect(calls).toEqual(sameTurn ? ['steer', 'submit'] : [])
  chat.dispose()
})

it('队列行引导立即显示正文，确认后保留气泡和相邻队列，正式回显替换气泡', async () => {
  const { chat, page, state } = await working({ entries: [{ kind: 'user', id: 'original', text: '原问题' }] })
  const shown = () => terminalChatItems(state().items, state().submission, state().confirmedSteers)
  expect(chat.enqueue?.('继续排队')).toBe(true)
  expect(chat.enqueue?.('优化平台侧')).toBe(true)
  const sent = chat.sendQueuedItem?.(1, state().queueVersion!, 'steer')
  const id = terminalSubmittingId(state())
  expect(id).toBeTruthy()
  expect(shown().at(-1)).toMatchObject({ id, text: '优化平台侧', pending: true })
  await vi.advanceTimersByTimeAsync(200)
  page.after = 'enqueue'
  page.entries = []
  page.enqueueDigest = 'digest'
  await vi.advanceTimersByTimeAsync(350)
  expect(await sent).toBe(true)
  expect(state().queueItems?.map(({ text }) => text)).toEqual(['继续排队'])
  expect(terminalSubmittingId(state())).toBeUndefined()
  expect(shown().map((item) => item.id)).toEqual(['original', id])
  expect(shown().at(-1)).toMatchObject({ pendingSteer: true, sendMode: 'steer' })

  page.after = 'typed-and-tool'
  page.enqueueDigest = undefined
  page.entries = [{ id: 'typed', kind: 'user', text: '优化平台侧', promptSource: 'typed' },
    { id: 'tool', kind: 'tool', toolId: 'tool', name: 'Read' }]
  await vi.advanceTimersByTimeAsync(600)
  expect(shown().map((item) => item.id)).toEqual(['original', id, 'typed', 'tool'])

  page.after = 'echo'
  page.entries = [{ id: 'echo', kind: 'user', text: '优化平台侧', promptSource: 'queued', steering: 'currentTurn' },
    { id: 'reply', kind: 'assistant', text: '已检查' }]
  await vi.advanceTimersByTimeAsync(600)
  expect(shown().map((item) => item.id)).toEqual(['original', 'typed', 'tool', 'echo', 'reply'])
  expect(shown().find((item) => item.id === 'echo')).toMatchObject({ steering: 'currentTurn' })
  expect(state().history?.editable.has('echo')).toBe(false)
  chat.dispose()
})

it('切回时恢复已确认的引导，每条正式回显只替换一个同文气泡', async () => {
  const historyKey = 'confirmed-steers'
  const { chat, page, state } = await working({}, '', historyKey)
  for (const after of ['first', 'second']) {
    const sent = chat.steer?.('同文')
    await vi.advanceTimersByTimeAsync(200)
    page.after = after
    page.enqueueDigest = 'digest'
    await vi.advanceTimersByTimeAsync(350)
    expect(await sent).toBe(true)
    page.enqueueDigest = undefined
  }
  const ids = state().confirmedSteers?.map(({ item }) => item.id)
  expect(ids).toHaveLength(2)
  chat.dispose()

  const reopened = await working({ after: 'echo-one', entries: [{ kind: 'user', id: 'one', text: '同文' }] }, '', historyKey)
  const shown = () => terminalChatItems(reopened.state().items, reopened.state().submission, reopened.state().confirmedSteers)
  expect(shown().map((item) => item.id)).toEqual(['one', ids?.[1]])
  reopened.page.after = 'echo-two'
  reopened.page.entries = [{ kind: 'user', id: 'one', text: '同文' }, { kind: 'user', id: 'two', text: '同文' }]
  await vi.advanceTimersByTimeAsync(600)
  expect(shown().map((item) => item.id)).toEqual(['one', 'two'])
  reopened.chat.dispose()
})

it.each(['截图 [image.png]', ''])('从队列插入指定图片消息 %j，核对送达后只移除该条', async (text) => {
  const { chat, page, calls, state } = await working()
  expect(chat.enqueue?.('保留')).toBe(true)
  expect(chat.enqueue?.(text, ['/tmp/image.png'])).toBe(true)
  expect(chat.sendQueuedItem?.(1, state().queueVersion!, 'steer')).toBe(false)
  const result = chat.sendQueuedItem?.(1, state().queueVersion!, 'insert')
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toEqual(['insert'])
  page.after = 'stopped'
  page.entries = [{ kind: 'interruption', id: 'stop' }]
  page.status = { state: 'idle', source: 'hook' }
  await vi.advanceTimersByTimeAsync(1600)
  expect(await result).toBe(true)
  expect(calls).toEqual(text ? ['insert', 'image', 'paste', 'submit'] : ['insert', 'image', 'submit'])
  expect(state().queueItems).toEqual([{ text: '保留', images: [] }])
  chat.dispose()
})

it.each(['可用', '已移除', '中断后移除'])('从输入框插入技能：中断并确认空闲后按技能单独提交，技能%s', async (reason) => {
  const text = '/agent-cli-x 10.25 proxy 加速'
  const skills = [{ name: 'agent-cli-x', scope: 'user' as const, description: '' }]
  const { chat, page, calls, state } = await working({ skills })
  await chat.loadSkills?.()
  // 输入框里的技能不能直接写进当前轮，只有队列行会改写后引导。
  expect(await chat.steer?.(text)).toBe(false)
  if (reason === '已移除') page.skills = []
  const result = chat.insert?.(text)
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toEqual(reason === '已移除' ? [] : ['insert'])
  if (reason === '中断后移除') page.skills = []
  page.after = 'stopped'
  page.entries = [{ kind: 'interruption', id: 'stop' }]
  page.status = { state: 'idle', source: 'hook' }
  await vi.advanceTimersByTimeAsync(5000)
  expect(await result).toBe(reason === '可用')
  expect(calls).toEqual(reason === '可用' ? ['insert', 'skill', 'submit'] : reason === '已移除' ? [] : ['insert'])
  if (reason !== '可用') expect(state().error).toBeTruthy()
  chat.dispose()
})

it('队列行可插入技能并只移除该条', async () => {
  const item = { text: '/agent-cli-x 10.25 proxy 加速', images: [] }
  const keep = { text: '保留', images: [] }
  expect(canSendTerminalQueueItem(item, 'insert')).toBe(true)
  expect(canSendTerminalQueueItem(item, 'steer', true, true)).toBe(true)
  expect(canSendTerminalQueueItem({ text: '/compact', images: [] }, 'steer', true, true)).toBe(false)
  expect(canSendTerminalQueueItem({ text: '/compact', images: [] }, 'insert')).toBe(false)
  let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [keep, item], turn: 'original', sharedTurn: true, itemDelivery: true, skillDelivery: true }
  const queue = async (p: TerminalQueueParams) => {
    expect(p.version).toBe(snapshot.version)
    snapshot = { ...snapshot, version: snapshot.version + '1', busy: p.action === 'claimItem' ? true : undefined,
      items: p.action === 'complete' ? [keep] : snapshot.items, turn: p.action === 'claimItem' ? snapshot.turn : undefined }
    return snapshot
  }
  const { chat, page, calls, state } = await working({ queue: snapshot, skills: [{ name: 'agent-cli-x', scope: 'user', description: '' }] }, '', undefined, queue)
  const sent = chat.sendQueuedItem?.(1, state().queueVersion!, 'insert')
  await vi.advanceTimersByTimeAsync(200)
  page.queue = undefined
  page.after = 'stopped'
  page.entries = [{ kind: 'interruption', id: 'stop' }]
  page.status = { state: 'idle', source: 'hook' }
  await vi.advanceTimersByTimeAsync(3000)
  expect(await sent).toBe(true)
  expect(calls).toEqual(['insert', 'skill', 'submit'])
  expect(state().queueItems).toEqual([keep])
  expect(state().error).toBeNull()
  chat.dispose()
})

it.each([
  ['/agent-cli-x 10.25 参考原始安装包', true, '请使用 /agent-cli-x 10.25 参考原始安装包'],
  ['/agent-cli-x', true, '请使用 /agent-cli-x 技能'],
  ['/agent-cli-x', false, '只能由用户直接调用'],
  ['/agent-cli-x', undefined, '不支持技能引导'],
  ['/removed', true, '技能已不可用'],
] as const)('队列行引导技能 %s（模型可调用：%s）', async (text, modelInvocable, expected) => {
  const { chat, page, calls, state } = await working({ skills: [{ name: 'agent-cli-x', scope: 'user', description: '',
    ...(modelInvocable === undefined ? {} : { modelInvocable }) }],
    queue: { version: 'v0', items: [{ text, images: [] }, { text: '保留', images: [] }], turn: 'original', sharedTurn: true, itemDelivery: true, skillDelivery: true } },
  '', undefined, async (p) => ({ version: p.version + '1', sharedTurn: true, itemDelivery: true, skillDelivery: true,
    items: p.action === 'complete' ? [{ text: '保留', images: [] }] : [{ text, images: [] }, { text: '保留', images: [] }],
    turn: 'original', ...(p.action === 'claimItem' ? { busy: true as const, claimed: 0 } : {}) }))
  const sent = chat.sendQueuedItem?.(0, state().queueVersion!, 'steer')
  await vi.advanceTimersByTimeAsync(200)
  if (!expected.startsWith('请使用')) {
    expect(await sent).toBe(false)
    expect(calls).toEqual([])
    expect(state().error).toContain(expected)
    // 未写入终端，仍按原轮等本轮结束自动发送。
    expect(state().queueItems).toHaveLength(2)
    expect(state().queuePaused).toBe(false)
    chat.dispose()
    return
  }
  expect(state().submission?.item).toMatchObject({ text: expected })
  page.queue = undefined
  page.after = 'queued'
  page.enqueueDigest = 'digest'
  await vi.advanceTimersByTimeAsync(350)
  expect(await sent).toBe(true)
  expect(calls).toEqual(['steer', 'submit'])
  expect(state().queueItems).toEqual([{ text: '保留', images: [] }])
  chat.dispose()
})

it.each(['匹配', '重复', '不符', '重放', '接管', '重置', '超时'])('只按当前引导的新增入队摘要确认，不补发：%s', async (reason) => {
  const { chat, page, state, calls } = await working()
  expect(state()).toMatchObject({ canSteer: true, canInsert: true })
  expect(await chat.steer?.(' /login')).toBe(false)
  expect(await chat.insert?.('!cmd')).toBe(false)
  const confirm = vi.fn()
  const result = chat.steer?.('引导', confirm)
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toEqual(['steer', 'submit'])
  page.after = reason === '重放' ? 'start' : 'end'
  if (reason === '接管') page.steerId = undefined
  if (reason === '重置') page.reset = true
  if (reason !== '超时') page.enqueueDigest = reason === '重复' ? null : reason === '不符' ? 'other' : 'digest'
  await vi.advanceTimersByTimeAsync(3100)
  expect(await result).toBe(reason === '匹配')
  if (reason === '匹配') expect(state()).toMatchObject({ delivery: 'queued', confirmedSteers: [{ item: { text: '引导' } }] })
  else expect(state()).toMatchObject({ error: expect.any(String), submission: { item: { text: '引导', sendError: 'unconfirmed' } } })
  if (reason === '超时') expect(state()).toMatchObject({ writable: true, canSteer: false, canInsert: false })
  page.after = 'late'
  page.enqueueDigest = 'digest'
  await vi.advanceTimersByTimeAsync(2500)
  expect(confirm).toHaveBeenCalledTimes(reason === '超时' ? 1 : 0)
  if (reason === '超时') expect(state().confirmedSteers).toMatchObject([{ item: { text: '引导', pending: false } }])
  expect(calls).toEqual(['steer', 'submit'])
  chat.dispose()
})

it.each([true, false])('匹配中断后的回填并确认清空，转录在中断后到达：%s', async (late) => {
  const original = { kind: 'user', id: 'original', text: '原问题有两行\n再补一行' } as const
  const { chat, page, calls, draft, state } = await working({ clearRestoredPrompt: true, entries: late ? [] : [original] })
  expect(chat.enqueue?.('插入正文')).toBe(true)
  expect(chat.enqueue?.('下一条')).toBe(true)
  const result = chat.sendQueuedItem?.(0, state().queueVersion!, 'insert')
  await vi.advanceTimersByTimeAsync(200)
  page.status = { state: 'idle', source: 'hook' }
  page.entries = late ? [original] : []
  if (late) page.after = 'original-recorded'
  draft('原问题有两行\n  再补一行')
  await vi.advanceTimersByTimeAsync(250)
  expect(calls).toEqual(['insert', 'clearRestoredPrompt'])
  page.entries = []
  draft('原问题有两行\n  再补一行')
  await vi.advanceTimersByTimeAsync(400)
  expect(calls).toEqual(['insert', 'clearRestoredPrompt'])
  draft('')
  await vi.advanceTimersByTimeAsync(1600)
  expect(await result).toBe(true)
  expect(calls).toEqual(['insert', 'clearRestoredPrompt', 'paste', 'submit'])
  expect(state().error).toBeNull()
  expect(state().queueItems).toEqual([{ text: '下一条', images: [] }])
  chat.dispose()
})

it.each([true, false])('手写内容或旧目标的原问题回填仍保留，后来清空也不再发送：%s', async (enableClear) => {
  const { chat, page, calls, draft, state } = await working({ clearRestoredPrompt: enableClear ? true : undefined,
    entries: [{ kind: 'user', id: 'original', text: '原始问题' }] })
  const result = chat.insert?.('插入正文')
  await vi.advanceTimersByTimeAsync(200)
  page.status = { state: 'idle', source: 'hook' }
  page.entries = []
  draft(enableClear ? '手工输入' : '原始问题')
  await vi.advanceTimersByTimeAsync(250)
  expect(state().sending).toBe(false)
  expect(state().submission).toBeUndefined()
  expect(state().error).toContain('终端输入框已有内容')
  draft('')
  page.after = 'stopped'
  page.entries = [{ kind: 'interruption', id: 'stop' }]
  await vi.advanceTimersByTimeAsync(5000)
  expect(await result).toBe(false)
  expect(calls).toEqual(['insert'])
  chat.dispose()
})

it.each(['匹配', '接管', '审批', '仅空闲', '仅中断', '回填', '离开'])('插入须中断并确认空闲，原草稿不能覆盖：%s', async (reason) => {
  const { chat, page, calls, draft } = await working()
  const result = chat.insert?.('插入正文')
  await vi.advanceTimersByTimeAsync(200)
  expect(calls).toEqual(['insert'])
  page.after = 'stopped'
  if (reason !== '仅空闲') page.entries = [{ kind: 'interruption', id: 'stop' }]
  if (reason !== '仅中断') page.status = { state: reason === '审批' ? 'blocked' : 'idle', source: 'hook' }
  if (reason === '接管') page.revision = 'taken'
  if (reason === '回填') draft('原始问题')
  if (reason === '离开') chat.setVisible?.(false)
  await vi.advanceTimersByTimeAsync(5200)
  expect(await result).toBe(reason === '匹配')
  expect(calls).toEqual(reason === '匹配' ? ['insert', 'paste', 'submit'] : ['insert'])
  chat.dispose()
})

it.each(['all', 'earlier'] as const)('CLI 把排队的引导退回输入框后撤下气泡，退回之后新入队的保留（%s）', async (queuePopped) => {
  const { chat, page, state } = await working()
  const sent = chat.steer?.('先前的引导')
  await vi.advanceTimersByTimeAsync(200)
  Object.assign(page, { after: 'queued', enqueueDigest: 'digest' })
  await vi.advanceTimersByTimeAsync(400)
  expect(await sent).toBe(true)
  expect(state().confirmedSteers).toHaveLength(1)
  Object.assign(page, { after: 'popped', enqueueDigest: undefined, queuePopped })
  await vi.advanceTimersByTimeAsync(1300)
  expect(state().confirmedSteers).toEqual([])
  expect(terminalChatItems(state().items, state().submission, state().confirmedSteers)).toEqual([])
  chat.dispose()
})

it('同一页里先退回旧引导再入队新引导时，只撤下旧的', async () => {
  const { chat, page, state } = await working()
  const first = chat.steer?.('旧引导')
  await vi.advanceTimersByTimeAsync(200)
  Object.assign(page, { after: 'queued', enqueueDigest: 'digest' })
  await vi.advanceTimersByTimeAsync(400)
  expect(await first).toBe(true)
  page.enqueueDigest = undefined
  await vi.advanceTimersByTimeAsync(1300)
  const second = chat.steer?.('新引导')
  await vi.advanceTimersByTimeAsync(200)
  Object.assign(page, { after: 'again', enqueueDigest: 'digest', queuePopped: 'earlier' })
  await vi.advanceTimersByTimeAsync(400)
  expect(await second).toBe(true)
  expect(state().confirmedSteers?.map(({ item }) => item.kind === 'user' && item.text)).toEqual(['新引导'])
  chat.dispose()
})
