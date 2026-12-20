// @vitest-environment jsdom
import type { TerminalDecisionView } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TerminalDecision } from './TerminalDecision'

let root: ReturnType<typeof createRoot>
const respond = vi.fn()
const terminal = vi.fn()
const render = (patch: Partial<TerminalDecisionView> = {}, busy = false, mobile = false) => {
  const decision: TerminalDecisionView = {
    kind: 'permission', title: '审批请求', detail: 'echo <b>1</b>\n' + 'x'.repeat(500),
    options: [
      { value: 'allow-once', label: '允许一次', description: '仅此操作', selected: true },
      { value: 'no:2', label: '拒绝' },
    ], revision: 'a', ...patch,
  }
  act(() => root.render(<TerminalDecision decision={decision} busy={busy} mobile={mobile} onRespond={respond} onTerminal={terminal} />))
}
const click = (label: string) => act(() => [...document.querySelectorAll('button')].find((button) => button.textContent === label)!.click())
const input = () => document.querySelector('input')!
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text)
  input().dispatchEvent(new Event('input', { bubbles: true }))
})
const enter = (init: KeyboardEventInit = {}) => act(() => {
  input().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...init }))
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  respond.mockClear()
  terminal.mockClear()
  vi.unstubAllGlobals()
})

it('完整展示审批原文，光标不预选，点击仅传原值，终端单独打开', () => {
  render()
  expect(document.body.textContent).toContain('echo <b>1</b>\n' + 'x'.repeat(500))
  expect(document.querySelector('b, [aria-checked], [aria-pressed], [autofocus]')).toBeNull()
  expect(respond).not.toHaveBeenCalled()
  click('拒绝')
  expect(respond).toHaveBeenCalledExactlyOnceWith('no:2')
  click('前往终端')
  expect(terminal).toHaveBeenCalledOnce()
  expect(respond).toHaveBeenCalledOnce()
  click('允许一次仅此操作')
  expect(respond).toHaveBeenLastCalledWith('allow-once')
  const old = document.querySelector('button')!
  old.focus()
  render({ revision: 'another' })
  expect(old.isConnected).toBe(false)
  expect(document.activeElement).not.toBe(document.querySelector('button'))
})

it('多选等候 CLI 回读，提交中所有操作禁用，切题和确认取消分别传递', () => {
  const patch = { kind: 'question' as const, multi: true, previous: true, next: true, confirm: '提交选择', cancel: '放弃' }
  render(patch)
  const check = () => document.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')
  click('允许一次仅此操作')
  expect(check()).toBe('false')
  render(patch, true)
  expect(document.querySelector('input')).toBeNull()
  for (const button of document.querySelectorAll('button')) {
    expect(button.disabled).toBe(true)
    button.click()
  }
  expect(terminal).not.toHaveBeenCalled()
  expect(respond).toHaveBeenCalledOnce()
  render({ ...patch, options: [{ value: 'allow-once', label: '允许一次', checked: true }] })
  expect(check()).toBe('true')
  for (const label of ['上一题', '下一题', '提交选择', '放弃']) click(label)
  expect(respond.mock.calls).toEqual([['allow-once'], ['previous'], ['next'], ['confirm'], ['cancel']])
})

it('手机使用普通聊天的待处理入口和选项控件，二选一审批仍须独立确认', () => {
  const no = { value: 'no', label: '拒绝', selected: true }
  const yes = { value: 'yes', label: '允许本次操作', selected: false }
  render({ options: [no, yes], confirm: '确认拒绝' }, false, true)
  expect(document.querySelector('.qn-card.qn-approval[data-pending-card]')).not.toBeNull()
  expect(document.querySelector('.qn-choice[aria-checked="true"]')?.textContent).toBe('拒绝')
  click('允许本次操作')
  expect(respond).toHaveBeenCalledExactlyOnceWith('yes')
  render({
    revision: 'yes-visible', options: [{ ...no, selected: false }, { ...yes, selected: true }],
    confirm: '确认允许本次操作',
  }, false, true)
  expect(document.querySelector('.qn-choice[aria-checked="true"]')?.textContent).toBe('允许本次操作')
  click('确认允许本次操作')
  expect(respond.mock.calls).toEqual([['yes'], ['confirm']])
})

it('手机编号审批默认只展开本次允许和拒绝，详情与其他授权独立展开', () => {
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200)
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
  const patch = { options: [
    { value: '1', label: '允许本次操作' },
    { value: '2', label: '允许本会话写入', description: '仅限完整的项目路径' },
    { value: '3', label: '拒绝' },
  ] }
  try {
    render(patch, false, true)
    expect(document.querySelector('.qn-compact-approval-detail')?.getAttribute('data-expanded')).toBe('false')
    expect(document.body.textContent).not.toContain('允许本会话写入')
    click('详情')
    expect(document.querySelector('.qn-compact-approval-detail')?.getAttribute('data-expanded')).toBe('true')
    expect(document.body.textContent).toContain('echo <b>1</b>\n' + 'x'.repeat(500))
    click('其他授权选项')
    expect(document.body.textContent).toContain('仅限完整的项目路径')
    expect(respond).not.toHaveBeenCalled()
    click('允许本会话写入仅限完整的项目路径')
    expect(respond).toHaveBeenCalledExactlyOnceWith('2')
    render({ ...patch, revision: 'b' }, false, true)
    expect(document.body.textContent).not.toContain('允许本会话写入')
  } finally {
    scrollHeight.mockRestore()
    clientHeight.mockRestore()
  }
})

it('电脑编号审批把拒绝放在本次允许旁，长授权范围可独立查看', () => {
  render({ options: [
    { value: '1', label: '允许本次操作' },
    { value: '2', label: '允许本会话写入', description: '保留原生授权范围' },
    { value: '3', label: '拒绝' },
  ] })
  const once = [...document.querySelectorAll('button')].find((button) => button.textContent === '允许本次操作')!
  expect(once.nextElementSibling?.textContent).toBe('拒绝')
  expect(document.body.textContent).not.toContain('保留原生授权范围')
  click('其他授权选项')
  expect(document.body.textContent).toContain('保留原生授权范围')
  expect(respond).not.toHaveBeenCalled()
  click('拒绝')
  expect(respond).toHaveBeenCalledExactlyOnceWith('3')
})

it('单选先让我选择，再显式提交，面板变化时取消本地选择', () => {
  const question = { kind: 'question' as const, singleChoice: true, options: [
    { value: '1', label: '苹果', selected: true }, { value: '2', label: '梨' },
  ] }
  render({ ...question, screenSeq: 1 })
  expect(document.querySelector('[role="radio"][aria-checked="true"]')).toBeNull()
  click('梨')
  expect(respond).not.toHaveBeenCalled()
  expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('梨')
  render({ ...question, screenSeq: 2 })
  click('提交回答')
  expect(respond).not.toHaveBeenCalled()
  click('苹果')
  click('提交回答')
  expect(respond).toHaveBeenCalledExactlyOnceWith('1')
})

it('自定义答案仅主动提交，拒绝空白和超长，输入法选词不提交，切题不带入旧答案', () => {
  render({ kind: 'question', custom: true })
  expect(input().maxLength).toBe(256)
  type('  ')
  click('提交回答')
  type('字'.repeat(257))
  enter()
  type(' 蓝色 ')
  enter({ isComposing: true })
  enter({ repeat: true })
  expect(respond).not.toHaveBeenCalled()
  enter()
  expect(respond).toHaveBeenCalledExactlyOnceWith('text:蓝色')
  render({ kind: 'question', custom: true, revision: 'b' })
  expect(input().value).toBe('')
  type('新答案')
  click('提交回答')
  expect(respond).toHaveBeenLastCalledWith('text:新答案')
})

it.each([false, true])('恢复方式和计划审批的选项直接发送所选编号，不把其中一项标成拒绝（手机 %s）', (mobile) => {
  render({ kind: 'menu', cancel: undefined, options: [
    { value: '1', label: '从摘要恢复' }, { value: '2', label: '恢复完整对话' }, { value: '3', label: '不再询问' }] }, false, mobile)
  expect(document.body.textContent).toContain('等待选择')
  expect(document.body.textContent).not.toContain('取消')
  click('恢复完整对话')
  expect(respond).toHaveBeenCalledExactlyOnceWith('2')
  render({ kind: 'plan', revision: 'b', detail: '# 计划', cancel: '继续规划', options: [
    { value: '1', label: '批准，使用自动模式' }, { value: '2', label: '批准，逐次确认编辑' }] }, false, mobile)
  expect(document.body.textContent).toContain('# 计划')
  expect(document.querySelector('.qn-button-danger, .text-qn-danger')).toBeNull()
  click('继续规划')
  expect(respond).toHaveBeenLastCalledWith('cancel')
})

it.each([false, true])('固定面板内不再套卡片，保留题签和笔形入口，手机 %s', (mobile) => {
  const decision: TerminalDecisionView = {
    kind: 'question', title: '通知方式', detail: '怎么通知？', singleChoice: true, revision: 'a',
    options: [{ value: '1', label: '发到群里' }, { value: '2', label: '自定义回答', other: true }],
  }
  act(() => root.render(<TerminalDecision embedded decision={decision} busy={false} mobile={mobile} onRespond={respond} onTerminal={terminal} />))
  expect(document.querySelector('section, [data-pending-card]')).toBeNull()
  expect(document.body.textContent).toContain('通知方式怎么通知？')
  expect(document.body.textContent).not.toContain('等待回答')
  expect(document.querySelectorAll('[role="radio"]')).toHaveLength(1)
  expect(document.querySelector('.qn-question-actions')?.textContent).toBe('前往终端提交回答')
  click('自定义回答')
  expect(respond).toHaveBeenCalledExactlyOnceWith('2')
})

it('审批原文里带行号的增删行加底色，文字和空白不变', () => {
  const detail = 'src/a.ts\n 11  const a = 1\n 12 -const b = 2\n 12 +const b = 3\n - 普通列表\n3 * 1 = 2'
  for (const mobile of [false, true]) {
    render({ detail, revision: String(mobile) }, false, mobile)
    expect(document.querySelector('pre')?.textContent).toBe(detail)
    expect(Array.from(document.querySelectorAll('pre span'), (line) => [line.textContent, line.className])).toEqual([
      [' 12 -const b = 2\n', 'bg-qn-danger/15'], [' 12 +const b = 3\n', 'bg-qn-ok/15']])
  }
})
