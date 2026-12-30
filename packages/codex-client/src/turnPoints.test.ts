import { describe, expect, it } from 'vitest'
import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import type { ItemView, ThreadView, TurnMeta } from './conversation'
import { groupTurns } from './turnGroups'
import { continuationMessageId, branchPoint, canReviseMessage, interruptedContinueUserId, interruptedResend, interruptedTurnUserId, messageRevisionModes, turnOpeningMessages } from './turnPoints'

const user = (id: string, extra: Partial<Extract<ItemView, { kind: 'user' }>> = {}): ItemView =>
  ({ kind: 'user', id, text: id, ...extra })
const agent = (id: string): ItemView => ({ kind: 'agent', id, text: id, streaming: false })
const turn = (id: string, ...itemIds: string[]): TurnMeta =>
  ({ id, itemIds, outcome: 'completed', startedAtMs: null, durationMs: null })

const items = [user('u1'), agent('a1'), user('u2'), agent('a2'), user('s2', { steering: 'currentTurn' })]
const turns = [turn('one', 'u1', 'a1'), turn('two', 'u2', 'a2', 's2')]

describe('轮次定位', () => {
  it('只有开启一轮的用户消息可作为起点', () => {
    expect([...turnOpeningMessages({ items, turns })]).toEqual([['u1', 'one'], ['u2', 'two']])
  })

  it('Agent 自行开始的轮次里并入的消息、待确认气泡不算', () => {
    const view = {
      items: [agent('auto'), user('late', { steering: 'nextTurn' }), user('pending', { pending: true })],
      turns: [turn('auto-turn', 'auto', 'late'), turn('next', 'pending')],
    }
    expect(turnOpeningMessages(view).size).toBe(0)
  })

  it('同一条目有实时和历史两份轮次记录时用后写入的', () => {
    expect(turnOpeningMessages({ items: [user('u1')], turns: [turn('live-uuid', 'u1'), turn('turn-x-0', 'u1')] }).get('u1'))
      .toBe('turn-x-0')
  })

  it('识别有前序轮次与无前序轮次的边界', () => {
    expect(branchPoint({ items, turns }, 'u2')).toEqual({ kind: 'turn', turnId: 'one' })
    expect(branchPoint({ items, turns }, 'u1')).toEqual({ kind: 'start' })
  })

  it('上一轮未加载时要求向前翻页', () => {
    const view = { items: items.slice(2), turns: turns.slice(1), historyCursor: { turns: 'c' } }
    expect(branchPoint(view, 'u2')).toEqual({ kind: 'earlier' })
  })

  it('归属不明时不猜测，提示条目忽略', () => {
    expect(branchPoint({ items: [user('lost'), user('u2')], turns: [turn('two', 'u2')] }, 'u2')).toBeNull()
    expect(branchPoint({ items, turns }, 'missing')).toBeNull()
    const noticed = [items[0]!, items[1]!, { kind: 'notice', id: 'n', text: '' } as ItemView, items[2]!]
    expect(branchPoint({ items: noticed, turns }, 'u2')).toEqual({ kind: 'turn', turnId: 'one' })
  })
})

describe('编辑重发规则（两端共用）', () => {
  const openers = turnOpeningMessages({ items, turns })

  it.each(['codex', 'claude', 'pi'] as const)('%s 只回退开场消息，历史缺少引导标记时也不会误删同轮前文', (agent) => {
    const view: ThreadView = {
      id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [],
      items: [...items, user('unmarked'), user('next', { steering: 'nextTurn' })],
      turns: [turns[0]!, turn('two', 'u2', 'a2', 's2', 'unmarked'), turn('three', 'next')],
    }
    const modes = messageRevisionModes(view, AGENT_CAPABILITIES[agent])
    expect(modes.get('u2')).toBe('revert')
    expect(modes.get('next')).toBe('revert')
    expect(modes.has('s2')).toBe(false)
    expect(modes.has('unmarked')).toBe(false)
  })

  it.each(['completed', 'interrupted'] as const)('超长轮次只加载尾页时，不把页首用户消息当作开场（%s）', (outcome) => {
    const view: ThreadView = {
      id: 'thread', status: 'idle', activity: outcome, activeTurnId: null, pendingApprovals: [],
      items: [user('late')], turns: [{ ...turn('two', 'late'), outcome }],
      historyCursor: { turn: { id: 'two', items: [], itemsView: 'notLoaded', rootTurnId: null, status: outcome,
        error: null, startedAt: null, completedAt: null, durationMs: null }, items: 'older', nextTurn: null },
    }
    for (const caps of Object.values(AGENT_CAPABILITIES)) {
      expect(messageRevisionModes(view, caps).get('late')).not.toBe('revert')
    }
  })

  it('运行中都不能改；支持轮内消息回退的 Agent 可修改引导消息', () => {
    expect(canReviseMessage({ revert: true, revertSteeredTurn: true }, true, 'u1', openers)).toBe(false)
    expect(canReviseMessage({ revert: true, revertSteeredTurn: true }, false, 's2', openers)).toBe(true)
    expect(canReviseMessage({ revert: true, revertSteeredTurn: false }, false, 'u2', openers)).toBe(true)
    expect(canReviseMessage({ revert: true, revertSteeredTurn: false }, false, 's2', openers)).toBe(false)
    expect(canReviseMessage({ revert: false, revertSteeredTurn: false }, false, 'u1', openers)).toBe(false)
  })

})

describe('停止后的继续消息', () => {
  const clientId = continuationMessageId('12345678-1234-4000-8000-123456789abc')
  it('only hides button submissions, including before echo and after history reload', () => {
    const prompt = user(clientId, { text: '继续', pending: true })
    const manual = user('manual', { text: '继续' })
    const keys = (...items: ItemView[]) => groupTurns(items, undefined, false).map(entry => entry.key)
    expect(keys(prompt, manual)).toEqual(['manual'])
    expect(keys(user('echo', { clientId, text: 'Continue' }), manual)).toEqual(['manual'])
    expect(keys(user(clientId, { text: '继续' }), agent('reply'))).toEqual(['reply'])
    expect(keys(user(clientId, { text: '继续', sendError: 'failed' }))).toEqual([clientId])
  })

  const stopped = (id: string, ...itemIds: string[]): TurnMeta => ({ ...turn(id, ...itemIds), outcome: 'interrupted' })
  it('连续续跑后中断仍在原消息下显示继续，编辑入口仍按实际轮次定位', () => {
    const turns = [stopped('one', 'u1', 'a1'), stopped('two', 'c1', 'a2'), stopped('three', 'c2')]
    const view: ThreadView = {
      id: 'thread', status: 'error', activity: 'interrupted', activeTurnId: null, pendingApprovals: [],
      items: [user('u1'), agent('a1'), user('c1', { clientId, text: '继续' }), agent('a2'), user('c2', { clientId, text: 'Continue' })],
      turns,
    }
    expect(interruptedContinueUserId(view)).toBe('u1')
    expect(interruptedTurnUserId(view)).toBe('c2')
    expect(interruptedContinueUserId({ ...view, activity: 'failed' })).toBeUndefined()
    expect(interruptedContinueUserId({ ...view, turns: [...turns, stopped('unknown')] })).toBeUndefined()
    expect(interruptedContinueUserId({ ...view, turns: undefined, items: [user('u1'), agent('a1'), user('bad', { sendError: 'failed' })] })).toBe('u1')
  })

  it('Claude 没有任何输出就中断时重发原消息和图片，已有输出或其他 Agent 仍发继续', () => {
    const image = { type: 'image' as const, url: 'data:image/png;base64,cG5n' }
    const ask = user('u1', { text: '[image.png] 看这里', images: [image.url], inputExtras: [image] })
    const view: ThreadView = {
      id: 'thread', status: 'error', activity: 'interrupted', activeTurnId: null, pendingApprovals: [],
      items: [ask], turns: [stopped('one', 'u1')],
    }
    const text = { type: 'text', text: '[image.png] 看这里', text_elements: [] }
    const resend = { text: '[image.png] 看这里', attachments: [image], input: [text, image] }
    expect(interruptedResend('claude', view)).toEqual(resend)
    expect(interruptedResend('codex', view)).toBeUndefined()
    expect(interruptedResend('pi', view)).toBeUndefined()
    const resumed = { ...view, items: [ask, user('c1', { clientId, text: '继续' })], turns: [stopped('one', 'u1'), stopped('two', 'c1')] }
    expect(interruptedResend('claude', resumed)).toEqual(resend)
    expect(interruptedResend('claude', { ...view, items: [ask, agent('a1')], turns: [stopped('one', 'u1', 'a1')] })).toBeUndefined()
    const thinking: ItemView = { kind: 'reasoning', id: 'r1', summary: '', streaming: false }
    expect(interruptedResend('claude', { ...view, items: [ask, thinking], turns: [stopped('one', 'u1', 'r1')] })).toBeUndefined()
    expect(interruptedResend('claude', { ...view, status: 'running' })).toBeUndefined()
  })

  it.each(['claude', 'codex', 'pi'] as const)('%s 中断首轮、临时会话与普通会话的编辑方式', (kind) => {
    const caps = AGENT_CAPABILITIES[kind]
    const view: ThreadView = {
      id: 'thread', status: 'error', activity: 'interrupted', activeTurnId: null, pendingApprovals: [],
      items: [user('u1', { pending: true }), user('retry', { clientId, text: '继续' })],
      turns: [stopped('one', 'u1'), stopped('two', 'retry')],
    }
    expect(messageRevisionModes(view, caps).get('u1')).toBe(kind === 'claude' ? 'replace' : 'revert')
    // 已有输出说明 Claude 保存过原消息，首轮无法回退。
    const replied = { ...view, items: [user('u1'), agent('a1')], turns: [stopped('one', 'u1', 'a1')] }
    expect(messageRevisionModes(replied, caps).get('u1')).toBe(kind === 'claude' ? 'savedFirst' : 'revert')
    if (kind === 'claude') {
      const current = { ...replied, claudeFirstTurnReset: true as const }
      expect(messageRevisionModes(current, caps).get('u1')).toBe('restart')
      expect(messageRevisionModes({ ...current, status: 'idle', activity: 'completed', turns: [turn('one', 'u1', 'a1')] }, caps).get('u1')).toBe('restart')
      expect(messageRevisionModes(current, caps, true).get('u1')).toBe('unavailable')
    }
    expect([...messageRevisionModes(view, caps, true)]).toEqual([['u1', 'unavailable']])
    expect(messageRevisionModes({ ...view, status: 'running' }, caps).size).toBe(0)
    const later = { ...view, items: [user('earlier'), ...view.items], turns: [turn('prior', 'earlier'), ...view.turns!] }
    expect(messageRevisionModes(later, caps).get('u1')).toBe('revert')
    expect([...messageRevisionModes({ ...view, turns: undefined, items: [user('old')] }, caps)]).toEqual([['old', 'unavailable']])
  })
})
