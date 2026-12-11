import { expect, it } from 'vitest'
import { workerBrief, workerThreadTitle } from './delegationBrief'

it('单个执行方的说明不提同组，正文原样附在末尾', () => {
  const text = workerBrief({ prompt: '修复登录', agent: 'claude', worker: 'WinDev', worktree: false })
  expect(text).toContain('You are the worker "WinDev" (Claude)')
  expect(text).toContain('You are the only worker on this task.')
  expect(text).toContain('Do not delegate')
  expect(text.endsWith('Task:\n修复登录')).toBe(true)
})

it('多个执行方时列出其他称呼，不把自己算进去', () => {
  const text = workerBrief({ prompt: 'x', agent: 'codex', worker: 'A', peers: ['A', 'B', 'C'], worktree: true })
  expect(text).toContain('Other workers ("B", "C") received the same text')
  expect(text).toContain('isolated git worktree')
})

it('超长正文截断到协议上限', () => {
  expect(workerBrief({ prompt: '长'.repeat(32000), agent: 'pi', worker: 'w', worktree: false }).length).toBeLessThanOrEqual(32000)
})

it('会话名去掉模板前缀并跳过空行', () => {
  expect(workerThreadTitle('任务：\n  \n实现导出接口\n分工')).toBe('派发：实现导出接口')
  expect(workerThreadTitle('任务：新增订单导出')).toBe('派发：新增订单导出')
  expect(workerThreadTitle('很'.repeat(50))).toBe(`派发：${'很'.repeat(40)}…`)
})

it('lists attached image paths before the task text', () => {
  const text = workerBrief({ prompt: '看图修样式', agent: 'codex', worker: 'A', worktree: true, images: ['/work/.qingcode/terminal-paste/1/a.png'] })
  expect(text).toContain('Images attached to this task')
  expect(text.indexOf('- /work/.qingcode/terminal-paste/1/a.png')).toBeLessThan(text.indexOf('Task:'))
  expect(workerBrief({ prompt: 'x', agent: 'codex', worker: 'A', worktree: true })).not.toContain('Images attached')
})
