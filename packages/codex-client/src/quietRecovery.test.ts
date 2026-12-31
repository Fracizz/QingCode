import { describe, expect, it, vi } from 'vitest'
import type { ThreadView } from './conversationState'
import { CodexRpcError } from './rpc'
import { prepareQuietRetry, quietRetryAvailable, reconnectForModelChange } from './quietRecovery'

function quiet(): ThreadView {
  return {
    id: 't', status: 'running', activeTurnId: 'a', pendingApprovals: [],
    lastTurnConfig: { model: 'one', effort: 'high', serviceTier: 'fast' },
    turns: [{ id: 'a', itemIds: ['u'], startedAtMs: null, durationMs: null, observedStartAtMs: Date.now() - 61000 }],
    items: [{ kind: 'user', id: 'u', text: 'hello', inputExtras: [{ type: 'localImage', path: '/p' }] }],
  }
}

describe('Codex recovery', () => {
  it('only reconnects idle Codex on an actual model change', async () => {
    const view: ThreadView = { ...quiet(), status: 'idle', activeTurnId: null }
    const rpc = { request: vi.fn().mockResolvedValue({ threadId: 't', reconnected: true }) }
    for (const agent of ['claude', 'pi'] as const) expect(reconnectForModelChange(rpc, agent, view, [], { model: 'two' })).toBeUndefined()
    expect(reconnectForModelChange(rpc, 'codex', quiet(), [], { model: 'two' })).toBeUndefined()
    expect(reconnectForModelChange(rpc, 'codex', view, [], { model: 'one', effort: 'low' })).toBeUndefined()
    expect(reconnectForModelChange(rpc, 'codex', view, [], {})).toBeUndefined()
    expect(rpc.request).not.toHaveBeenCalled()
    await reconnectForModelChange(rpc, 'codex', view, [], { model: 'two' })
    expect(rpc.request).toHaveBeenCalledWith('qingcode/thread/recover', { threadId: 't', mode: 'switch', model: 'two' })
    rpc.request.mockRejectedValueOnce(new CodexRpcError('Method not found', -32601))
    await expect(reconnectForModelChange(rpc, 'codex', view, [], { model: 'two' })).resolves.toBeUndefined()
    rpc.request.mockRejectedValueOnce(new Error('timeout'))
    await expect(reconnectForModelChange(rpc, 'codex', view, [], { model: 'two' })).rejects.toThrow('timeout')
  })

  it.each(['ok', 'late', 'completed', 'switched', 'unconfirmed'])('checks the interrupt and preserves input (%s)', async scenario => {
    const view = quiet()
    const rpc = { request: vi.fn(async () => {
      view.status = 'idle'
      view.activeTurnId = null
      view.turns![0]!.outcome = scenario === 'completed' ? 'completed' : 'interrupted'
      if (scenario === 'switched') view.id = 'other'
      if (scenario === 'late') {
        view.turns![0]!.itemIds.push('reply')
        view.items.push({ kind: 'agent', id: 'reply', text: 'late', streaming: false })
      }
      return { threadId: 't', reconnected: scenario !== 'unconfirmed' }
    }) }
    const result = prepareQuietRetry(rpc, 't', 'a', 'retry', () => view)
    if (scenario === 'ok') await expect(result).resolves.toEqual({
      overrides: view.lastTurnConfig, input: [{ type: 'text', text: 'hello', text_elements: [] }, { type: 'localImage', path: '/p' }],
    })
    else await expect(result).rejects.toThrow()
    expect(rpc.request).toHaveBeenCalledTimes(1)
  })

  it('rejects early, stale, or ambiguous clicks before interrupting', async () => {
    const rpc = { request: vi.fn() }
    const view = quiet()
    await expect(prepareQuietRetry(rpc, 't', 'old', 'fork', () => view)).rejects.toThrow()
    view.turns![0]!.observedStartAtMs = Date.now()
    await expect(prepareQuietRetry(rpc, 't', 'a', 'fork', () => view)).rejects.toThrow()
    view.items.push({ kind: 'user', id: 'v', text: 'another' })
    view.turns![0]!.itemIds.push('v')
    expect(quietRetryAvailable(view)).toBe(false)
    expect(rpc.request).not.toHaveBeenCalled()
  })
})
