import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalChatInputParams, TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'

afterEach(() => vi.useRealTimers())

async function working(patch: Partial<TerminalChatReadResult> = {}, initial = '') {
  vi.useFakeTimers()
  const page: TerminalChatReadResult = {
    entries: [], after: 'start', writable: true, revision: '0', status: { state: 'working', source: 'hook' },
    deliveryCheck: true, queueTurn: 'original', steer: true, insert: true, ...patch,
  }
  const rule = '─'.repeat(50)
  let prompt = initial
  let body = ''
  let imageCount = 0
  let state!: TerminalChatState
  const calls: string[] = []
  const input = async (params: TerminalChatInputParams) => {
    expect(params.revision).toBe(page.revision)
    calls.push(params.action)
    if (params.action === 'steer' || params.action === 'paste') {
      body = params.text!
      prompt += body.replaceAll('\n', '\n  ').replaceAll('\n  \n', '\n\n')
    }
    if (params.action === 'image') prompt += `[Image #${++imageCount}]`
    if (params.action === 'insert') page.insertId = params.sendId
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
  const chat = createTerminalChat({ read: async () => ({ ...page }), input },
    () => [rule, '❯ ' + prompt, rule], (next) => { state = next }, { termId: 't', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(0)
  return { chat, page, calls, state: () => state, draft: (text: string) => { prompt = text } }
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
  if (reason === '匹配') expect(state().delivery).toBe('queued')
  else expect(state().error).toBeTruthy()
  if (reason === '超时') expect(state()).toMatchObject({ writable: true, canSteer: false, canInsert: false })
  page.after = 'late'
  page.enqueueDigest = 'digest'
  await vi.advanceTimersByTimeAsync(2500)
  expect(confirm).toHaveBeenCalledTimes(reason === '超时' ? 1 : 0)
  expect(calls).toEqual(['steer', 'submit'])
  chat.dispose()
})

it('中断后 CLI 回填原问题且未写中断记录时立即保留两份输入，后来清空也不再发送', async () => {
  const { chat, page, calls, draft, state } = await working()
  const result = chat.insert?.('插入正文')
  await vi.advanceTimersByTimeAsync(200)
  page.status = { state: 'idle', source: 'hook' }
  draft('原始问题')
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
