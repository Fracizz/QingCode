import { describe, expect, it } from 'vitest'
import {
  isTerminalEngaged,
  isTerminalRunning,
  rememberTerminalUrl,
  terminalStatusLabel,
  terminalStatusMark,
  terminalThreadStatus,
} from './terminalStatus'

describe('terminalStatus', () => {
  it('标签标记：完成只在非当前标签上提示', () => {
    expect(terminalStatusMark({ state: 'working', source: 'output' }, true)).toBe('working')
    expect(terminalStatusMark({ state: 'blocked', kind: 'permission', source: 'program' }, true)).toBe('blocked')
    expect(terminalStatusMark({ state: 'done', source: 'program' }, true)).toBeNull()
    expect(terminalStatusMark({ state: 'done', source: 'program' }, false)).toBe('done')
    // 看过之后切到别的标签也不再提示
    expect(terminalStatusMark({ state: 'done', source: 'hook' }, false, true)).toBeNull()
    expect(terminalStatusMark({ state: 'idle', source: 'program' }, false)).toBeNull()
    expect(terminalStatusMark(undefined, false)).toBeNull()
  })

  it('说明文字带上 CLI 自报的一行说明', () => {
    expect(terminalStatusLabel({ state: 'blocked', kind: 'permission', msg: 'approve Write: a.ts', source: 'program' })).toBe('等待审批：approve Write: a.ts')
    expect(terminalStatusLabel({ state: 'blocked', kind: 'question', source: 'program' })).toBe('等待回答')
    expect(terminalStatusLabel({ state: 'blocked', kind: 'auth', source: 'program' })).toBe('需要登录')
    expect(terminalStatusLabel({ state: 'idle', source: 'program' })).toBeNull()
  })

  it('项目状态点：终端里运行中才算，等待处理与完成不算', () => {
    expect(isTerminalRunning({ state: 'working', source: 'hook' }, false)).toBe(true)
    expect(isTerminalRunning(undefined, true)).toBe(true)
    expect(isTerminalRunning(undefined, false)).toBe(false)
    expect(isTerminalRunning({ state: 'blocked', kind: 'permission', source: 'hook' }, true)).toBe(false)
    expect(isTerminalRunning({ state: 'done', source: 'hook' }, false)).toBe(false)
    expect(isTerminalRunning({ state: 'error', source: 'program' }, false)).toBe(false)
  })

  it('本轮已停下但后台任务仍在运行时显示等待中并计入项目运行状态，出错和等待处理优先', () => {
    const status = { state: 'done', backgroundTasks: 1, source: 'hook' } as const
    expect(terminalThreadStatus(status, true)).toBe('waiting')
    expect(terminalThreadStatus({ ...status, state: 'idle' })).toBe('waiting')
    expect(terminalStatusMark(status, true)).toBe('waiting')
    expect(isTerminalRunning(status, false)).toBe(true)
    expect(terminalStatusLabel(status)).toBe('后台任务仍在运行…')
    // 旧版 Server 不区分命令，仍显示等待中；新版只剩命令时照常提示结果，关闭前仍确认。
    const commands = { ...status, backgroundCommands: 1 }
    expect(terminalThreadStatus({ ...commands, backgroundTasks: 2 })).toBe('waiting')
    expect(terminalThreadStatus(commands)).toBe('unread')
    expect(terminalStatusMark(commands, false)).toBe('done')
    expect(terminalStatusLabel(commands)).toBe('已完成')
    expect(isTerminalRunning(commands, false)).toBe(false)
    expect(isTerminalEngaged(commands, false)).toBe(true)
    expect(isTerminalEngaged({ state: 'done', source: 'hook' }, false)).toBe(false)
    expect(terminalThreadStatus({ ...status, state: 'error' })).toBe('failed')
  })

  it('侧栏状态映射', () => {
    expect(terminalThreadStatus({ state: 'blocked', kind: 'permission', source: 'program' })).toBe('pending')
    expect(terminalThreadStatus({ state: 'blocked', source: 'program' })).toBe('input')
    expect(terminalThreadStatus({ state: 'error', source: 'program' })).toBe('failed')
    // 完成后终端还没被看到时与对话一样显示「有新结果」，看过后不再提示
    expect(terminalThreadStatus({ state: 'done', source: 'hook' })).toBe('unread')
    expect(terminalThreadStatus({ state: 'done', source: 'hook' }, true)).toBeNull()
  })

  it('本地地址保留最近 5 个', () => {
    const urls = ['1', '2', '3', '4', '5'].map((port) => `http://localhost:${port}/`)
    expect(rememberTerminalUrl(urls, 'http://localhost:6/')).toEqual([...urls.slice(1), 'http://localhost:6/'])
    expect(rememberTerminalUrl(urls, urls[0]!)).toEqual([...urls.slice(1), urls[0]])
  })
})
