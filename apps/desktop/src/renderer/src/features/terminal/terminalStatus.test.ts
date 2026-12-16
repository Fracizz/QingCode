import { describe, expect, it } from 'vitest'
import {
  isTerminalRunning,
  rememberTerminalUrl,
  terminalPreviewUrl,
  terminalStatusLabel,
  terminalStatusMark,
  terminalThreadStatus,
  terminalUrlLabel,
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

  it('本轮已停下但后台任务仍在运行时算运行中，出错和等待处理优先', () => {
    const status = { state: 'done', backgroundTasks: 1, source: 'hook' } as const
    expect(terminalThreadStatus(status, true)).toBe('running')
    expect(terminalThreadStatus({ ...status, state: 'idle' })).toBe('running')
    expect(terminalStatusMark(status, true)).toBe('working')
    expect(isTerminalRunning(status, false)).toBe(true)
    expect(terminalStatusLabel(status)).toBe('后台任务仍在运行…')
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

  it('本地地址：0.0.0.0 换成 localhost，保留最近 5 个', () => {
    expect(terminalPreviewUrl('http://0.0.0.0:5173/app')).toBe('http://localhost:5173/app')
    expect(terminalPreviewUrl('http://[::1]:3000/')).toBe('http://[::1]:3000/')
    expect(terminalUrlLabel('http://0.0.0.0:5173/')).toBe('localhost:5173')
    expect(terminalUrlLabel('http://127.0.0.1:8000/docs')).toBe('127.0.0.1:8000/docs')
    const urls = ['1', '2', '3', '4', '5'].map((port) => `http://localhost:${port}/`)
    expect(rememberTerminalUrl(urls, 'http://localhost:6/')).toEqual([...urls.slice(1), 'http://localhost:6/'])
    expect(rememberTerminalUrl(urls, urls[0]!)).toEqual([...urls.slice(1), urls[0]])
  })
})
