// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyServerRequest, asyncQuestionReply, emptyState, parseAsyncQuestionReply, parseAsyncQuestions, USER_INPUT_METHOD, type ApprovalView, type ItemView, type QueuedAnswer } from '@qn/codex-client'
import { useQuestionPanel } from './QuestionPanel'

const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
const send = vi.fn(async () => true)
const jump = vi.fn()
const respond = vi.fn()
const reply = vi.fn()
const withdraw = vi.fn()
const dismiss = vi.fn<(ids: string[]) => Promise<void>>()
const ask = (id: string): ItemView => ({
  kind: 'agent', id, streaming: false, text: '', asyncQuestions: parseAsyncQuestions(id, [
    { title: '选择' + id, options: ['甲', '乙'] }, { title: '说明' + id },
  ]),
})
const first = ask('一')
const second = ask('二')
const button = (text: string) => [...host.querySelectorAll('button')].find((node) => node.textContent === text)!
const click = (text: string) => act(() => button(text).click())
const toggle = () => host.querySelector<HTMLButtonElement>('[data-question-panel] [aria-expanded]')!
const field = () => host.querySelector<HTMLInputElement>('[data-question-panel] input')!
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
  field().dispatchEvent(new Event('input', { bubbles: true }))
})

function Chat({ scope = 'one', items = [first], approvals = [], mobile, dismissed = [], queue }: {
  scope?: string; queue?: QueuedAnswer[]; dismissed?: string[]; items?: ItemView[]; approvals?: ApprovalView[]; mobile?: boolean
}) {
  const questions = useQuestionPanel({
    scope, mobile, items, approvals, queue, withdraw, dismissed, dismiss, asyncEnabled: true, reported: 0, cursor: null, loadEarlier: vi.fn(),
    offline: false, sending: false, submitting: () => false, respond, reply, jump, latest: vi.fn(),
  })
  return <>
    <div id="history">{questions.record('一')}</div>
    {questions.panel}
    <button onClick={() => void questions.guard(send)}>发送</button>
  </>
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([false, true])('keeps the selected native option when a question translation arrives (mobile = %s)', async mobile => {
  const visible = (translation?: [string, string][]) => {
    const params = { threadId: 'thread', itemId: 'ask', turnId: 'turn', isBlocking: true, autoResolutionMs: null,
      qingcodeQuestionTranslation: translation, questions: [
        { id: 'q', header: '', question: 'Which repo?', isOther: false, isSecret: false,
          options: [{ label: 'All repos', description: 'Include worktrees' }] },
      ] }
    const state = applyServerRequest(emptyState(), { id: 5, method: USER_INPUT_METHOD, params })
    return act(() => root.render(<Chat mobile={mobile} scope={'translation-' + mobile} items={[]}
      approvals={state.threads.thread!.pendingApprovals} />))
  }
  await visible()
  await act(() => host.querySelector<HTMLButtonElement>('[role="radio"]')!.click())
  await visible([['Which repo?', '选哪个仓库？'], ['All repos', '所有仓库'], ['Include worktrees', '包括工作树']])
  expect(host.querySelector('legend')?.textContent).toBe('选哪个仓库？')
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toContain('所有仓库')
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toContain('包括工作树')
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看原文"]')!.click())
  expect(host.querySelector('legend')?.textContent).toBe('Which repo?')
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看译文"]')!.click())
  await click('提交回答')
  expect(respond).toHaveBeenCalledWith(5, { q: ['All repos'] })
})

it('uses the native question and option in an asynchronous answer', async () => {
  const item: ItemView = { kind: 'agent', id: 'async', text: '', streaming: false,
    asyncQuestions: parseAsyncQuestions('async', [{ title: 'Pick a repo', options: ['All repos'] }]),
    questionTranslation: [['Pick a repo', '选择仓库'], ['All repos', '所有仓库']],
  }
  await act(() => root.render(<Chat scope="async-translation" items={[item]} />))
  await act(() => host.querySelector<HTMLButtonElement>('[role="radio"]')!.click())
  await click('提交回答')
  expect(parseAsyncQuestionReply(reply.mock.calls[0]![0])).toMatchObject([{ question: 'Pick a repo', answer: 'All repos' }])
})

it.each([false, true])('滚动区只留入口，翻题、切会话、折叠不会丢答案，手机 %s', async (mobile) => {
  const render = (scope: string, items = [first]) => act(() => root.render(<Chat scope={scope} items={items} mobile={mobile} />))
  await render('a')
  expect(host.querySelector('#history input')).toBeNull()
  await click('甲')
  await click('下一题')
  await type('回答草稿')
  await act(() => toggle().click())
  expect(toggle().ariaExpanded).toBe('false')
  await act(() => host.querySelector<HTMLButtonElement>('#history button')!.click())
  expect(toggle().ariaExpanded).toBe('true')
  expect(field().value).toBe('回答草稿')
  await click('查看上下文')
  expect(jump).toHaveBeenCalledWith('一')
  await render('b')
  expect(host.querySelector('[aria-checked="true"]')).toBeNull()
  await render('a', [first, second])
  expect(field().value).toBe('回答草稿')
  await click('第 1 题')
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe('甲')
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="下一组问题"]')!.click())
  expect(host.querySelector('legend')?.textContent).toContain('选择二')
  await render('a', [])
  expect(host.querySelector('[data-question-panel]')).toBeNull()
  await render('a')
  expect(host.querySelector('[aria-checked="true"]')).toBeNull()
})

it('直接发消息需要明确跳过，取消和切换对话都不发送', async () => {
  await act(() => root.render(<Chat />))
  await act(() => toggle().click())
  await click('发送')
  await click('先回答')
  expect(toggle().ariaExpanded).toBe('true')
  await click('发送')
  await act(() => root.render(<Chat scope="other" />))
  expect(host.querySelector('dialog')).toBeNull()
  expect(send).not.toHaveBeenCalled()
  expect(dismiss).not.toHaveBeenCalled()
  await click('发送')
  await click('跳过并发送')
  expect(send).toHaveBeenCalledOnce()
})

it.each([false, true])('跳过并发送只关闭确认时仍未答的题，保留排队的答案和新提问，手机 %s', async (mobile) => {
  const questions = first.kind === 'agent' ? first.asyncQuestions! : []
  const queue = [{ id: 7, text: asyncQuestionReply(questions, { [questions[0]!.id]: ['甲'] }) }]
  const render = (items: ItemView[], pending?: QueuedAnswer[]) =>
    act(() => root.render(<Chat scope={'skip-' + mobile} items={items} mobile={mobile} queue={pending} />))
  let finish!: () => void
  send.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(true) }))
  await render([first, second])
  await click('发送')
  await render([first, second], queue)
  await click('跳过并发送')
  expect(dismiss).not.toHaveBeenCalled()
  await render([first, second, ask('三')], queue)
  await act(() => finish())
  expect(dismiss).toHaveBeenCalledExactlyOnceWith([
    questions[1]!.id, ...(second.kind === 'agent' ? second.asyncQuestions!.map(({ id }) => id) : []),
  ])
  expect(withdraw).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
})

it('发送失败保留问题和回答草稿，消息已提交但关闭失败时只重试跳过', async () => {
  await act(() => root.render(<Chat scope="skip-failure" />))
  await click('甲')
  send.mockResolvedValueOnce(false)
  await click('发送')
  await click('跳过并发送')
  expect(dismiss).not.toHaveBeenCalled()
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe('甲')
  dismiss.mockRejectedValueOnce(new Error('离线'))
  await click('发送')
  await click('跳过并发送')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('无需重新发送')
  await click('跳过')
  expect(dismiss).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(2)
})

it('同步请求继续用原请求作答，不缓存秘密表单，不触发跳过确认', async () => {
  const request: ApprovalView = {
    requestId: 0, threadId: 't', kind: 'other', method: 'item/tool/requestUserInput', title: '提问', detail: '', raw: {},
    questions: [{ id: 'a', header: '', question: '输入', multiSelect: false, isSecret: true, isOther: true, options: [] }],
  }
  const render = (scope: string) => act(() => root.render(<Chat scope={scope} items={[]} approvals={[request]} />))
  await render('form')
  await type('test')
  await render('another')
  await render('form')
  expect(field().value).toBe('')
  await type('test2')
  await click('提交回答')
  expect(respond).toHaveBeenCalledExactlyOnceWith(0, { a: ['test2'] })
  await click('发送')
  expect(send).toHaveBeenCalledOnce()
})

it('按服务端待答数量补读历史，找到后立即停止', async () => {
  vi.useFakeTimers()
  const load = vi.fn(async (before: () => void) => { before() })
  function History() {
    const [page, setPage] = useState(0)
    return useQuestionPanel({
      scope: 'history', items: page >= 2 ? [first] : [], approvals: [], dismissed: [], dismiss, asyncEnabled: true, reported: 2,
      cursor: { turns: String(page) }, loadEarlier: async (before) => { await load(before); setPage(page + 1) },
      offline: false, sending: false, submitting: () => false, respond, reply, withdraw, jump, latest: vi.fn(),
    }).panel
  }
  await act(() => root.render(<History />))
  for (let i = 0; i < 4; i++) await act(() => vi.advanceTimersByTimeAsync(150))
  expect(load).toHaveBeenCalledTimes(2)
  expect(host.querySelector('legend')?.textContent).toBe('选择一')
})

it('服务端待答数过期时限制自动补读，允许手动继续', async () => {
  vi.useFakeTimers()
  const load = vi.fn(async (before: () => void) => { before() })
  function History() {
    const [page, setPage] = useState(0)
    return useQuestionPanel({
      scope: 'earlier', items: [], approvals: [], dismissed: [], dismiss, asyncEnabled: true, reported: 1,
      cursor: { turns: String(page) }, loadEarlier: async (before) => { await load(before); setPage(page + 1) },
      offline: false, sending: false, submitting: () => false, respond, reply, withdraw, jump, latest: vi.fn(),
    }).panel
  }
  await act(() => root.render(<History />))
  for (let i = 0; i < 6; i++) await act(() => vi.advanceTimersByTimeAsync(150))
  expect(load).toHaveBeenCalledTimes(3)
  await click('继续查找')
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(load).toHaveBeenCalledTimes(4)
})

it('标题只出现一次，MCP 表单用来源作标题', async () => {
  const request = (method: string, title: string): ApprovalView => ({
    requestId: 0, threadId: 't', kind: 'other', method, title, detail: '', raw: {},
    questions: [{ id: 'a', header: '', question: '输入', multiSelect: false, isSecret: false, isOther: true, options: [] }],
  })
  const render = (approval: ApprovalView) => act(() => root.render(<Chat items={[]} approvals={[approval]} />))
  await render(request('item/tool/requestUserInput', 'Agent 需要你的回答'))
  expect(toggle().textContent).toBe('等待回答')
  expect(host.textContent).not.toContain('Agent 需要你的回答')
  await render(request('mcpServer/elicitation/request', 'MCP 服务请求'))
  expect(toggle().textContent).toBe('MCP 服务请求')
})

it.each([false, true])('异步提问可关闭，不向 Agent 发消息，失败时保留并允许重试，手机 %s', async (mobile) => {
  const ids = first.kind === 'agent' ? first.asyncQuestions!.map(({ id }) => id) : []
  dismiss.mockRejectedValueOnce(new Error('未知方法'))
  await act(() => root.render(<Chat mobile={mobile} />))
  await click('甲')
  await click('跳过')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('未能关闭提问')
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe('甲')
  let finish!: () => void
  dismiss.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await click('跳过')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(button('跳过').disabled).toBe(true)
  expect(dismiss.mock.calls).toEqual([[ids], [ids]])
  await act(() => root.render(<Chat mobile={mobile} dismissed={ids} />))
  await act(() => finish())
  expect(host.querySelector('[data-question-panel]')).toBeNull()
  expect(host.querySelector('#history')?.textContent).toBe('')
  await click('发送')
  expect(send).toHaveBeenCalledOnce()
  expect(reply).not.toHaveBeenCalled()
})

it.each([false, true])('手机填写时点按钮不会先失焦，点击生效后再收起键盘，手机 %s', async (mobile) => {
  await act(() => root.render(<Chat scope={'focus-' + mobile} mobile={mobile} />))
  await act(() => field().focus())
  const option = [...host.querySelectorAll('button')].find((node) => node.textContent?.includes('乙'))!
  const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  await act(() => option.dispatchEvent(press))
  expect(press.defaultPrevented).toBe(mobile)
  expect(document.activeElement).toBe(field())
  await act(() => option.click())
  expect(option.getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement === field()).toBe(!mobile)
})

const answered = (item: ItemView, choice: string, note: string) => {
  const questions = item.kind === 'agent' ? item.asyncQuestions! : []
  return asyncQuestionReply(questions, { [questions[0]!.id]: [choice], [questions[1]!.id]: [note] })
}

it.each([false, true])('退回的答案可展开修改并重新提交，替换原排队项，手机 %s', async (mobile) => {
  const queue = [{ id: 7, text: answered(first, '甲', '旧说明'), error: '上一轮未完成，队列已暂停' }]
  await act(() => root.render(<Chat scope={'retained-' + mobile} mobile={mobile} queue={queue} />))
  expect(toggle().textContent).toContain('回答已保留')
  await act(() => toggle().click())
  expect(toggle().ariaExpanded).toBe('false')
  await act(() => toggle().click())
  expect(toggle().ariaExpanded).toBe('true')
  // 本窗口没有草稿时回填已提交的答案。
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe('甲')
  await click('乙')
  await click('下一题')
  expect(field().value).toBe('旧说明')
  await click('提交回答')
  expect(reply).toHaveBeenCalledExactlyOnceWith(answered(first, '乙', '旧说明'), [7])
})

it('跳过退回的答案时一并移出队列，关闭失败则保留', async () => {
  const queue = [{ id: 7, text: answered(first, '甲', '说明'), error: '已暂停' }]
  await act(() => root.render(<Chat scope="skip-retained" queue={queue} />))
  dismiss.mockRejectedValueOnce(new Error('离线'))
  await click('跳过')
  expect(withdraw).not.toHaveBeenCalled()
  dismiss.mockResolvedValueOnce()
  await click('跳过')
  expect(withdraw).toHaveBeenCalledExactlyOnceWith(7)
})

it('多组提问提交后转到下一组，前一组退回时不抢占，仍可从消息处打开重答', async () => {
  const render = (queue?: QueuedAnswer[]) => act(() => root.render(<Chat scope="many" items={[first, second]} queue={queue} />))
  const legend = () => host.querySelector('legend')?.textContent
  await render()
  await click('甲')
  await click('下一题')
  await type('说明')
  await click('提交回答')
  expect(legend()).toBe('选择二')
  await click('乙')
  await render([{ id: 7, text: answered(first, '甲', '说明'), error: '已暂停' }])
  expect(legend()).toBe('选择二')
  expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe('乙')
  await act(() => host.querySelector<HTMLButtonElement>('#history button')!.click())
  expect(toggle().textContent).toBe('回答已保留')
  expect(field().value).toBe('说明')
  expect(button('提交回答').disabled).toBe(false)
})
