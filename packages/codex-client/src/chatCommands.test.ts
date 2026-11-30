import { describe, expect, it } from 'vitest'
import { chatCommandQuery, chatCommandUnavailable, exactChatCommand, matchingChatCommands, planCommandTask } from './chatCommands'

describe('斜杠命令匹配', () => {
  it('支持带冒号、点和下划线的原生命令名', () => {
    expect(chatCommandQuery('/skill:Deploy')).toBe('skill:deploy')
    expect(chatCommandQuery('  /plugin:do_it.now')).toBe('plugin:do_it.now')
    expect(chatCommandQuery('/')).toBe('')
  })

  it('路径和带参数的正文不是命令查询', () => {
    expect(chatCommandQuery('/usr/bin')).toBeUndefined()
    expect(chatCommandQuery('/review 看一下')).toBeUndefined()
    expect(chatCommandQuery('看看 /tmp')).toBeUndefined()
  })

  it('放宽后仍只有内置命令按本地命令执行', () => {
    expect(exactChatCommand('/help', 'codex')?.name).toBe('help')
    expect(exactChatCommand('/skill:help', 'codex')).toBeUndefined()
    expect(exactChatCommand('/help.', 'codex')).toBeUndefined()
  })

  it('Claude 与 Codex 识别本地 /plan，pi 保留给扩展', () => {
    expect(exactChatCommand('/plan', 'claude')?.id).toBe('plan')
    expect(exactChatCommand('/plan\n任务\n细节', 'claude')?.id).toBe('plan')
    expect(planCommandTask('/plan\n任务\n细节')).toBe('任务\n细节')
    expect(exactChatCommand('/plan.md', 'claude')).toBeUndefined()
    expect(exactChatCommand('/plan 任务', 'pi')).toBeUndefined()
    expect(matchingChatCommands('plan', 'pi')).toEqual([])
    expect(exactChatCommand('/plan', 'codex')?.id).toBe('plan')
    expect(chatCommandUnavailable('plan', {
      agent: 'codex', running: false, thread: true, busy: false, compactBlocked: null, hasReply: false,
    })).toBe('当前 Agent 不支持计划模式')
  })
})
