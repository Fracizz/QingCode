import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { QUEUE_STORAGE_KEY } from './queuedSends'
import { serializeConnections } from './state'
import { modelPrefsOf, useApp } from './store'

it('切换电脑后仍把已收回的代发结果保存到来源电脑', async () => {
  const gateway = createGateway()
  const source = {
    id: 'desktop-a', name: '电脑 A', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑 A', createdAt: 0,
  }
  const other = { ...source, id: 'desktop-b', name: '电脑 B', host: '192.168.1.3' }
  const first = { model: 'gpt-5.5-codex', effort: 'high', serviceTier: null }
  const last = { model: 'gpt-5.5-mini', effort: 'low', serviceTier: null }
  const otherPrefs = { model: 'gpt-5.5-codex', effort: 'medium', serviceTier: null }
  const threads = [{ id: 'first-thread', prefs: first }, { id: 'second-thread', prefs: last }]
  const queued = Object.fromEntries(threads.map(({ id, prefs }) => [JSON.stringify([source.id, 'local', 'codex', id]), {
    fp: source.fp,
    items: [{ id, text: id, annotations: [], attachments: [], delegate: false, overrides: prefs, relayPending: true }],
  }]))
  let returnSourceResult!: () => void
  const sourceResult = new Promise<void>((resolve) => { returnSourceResult = resolve })
  let notifySourceStarted!: () => void
  const sourceStarted = new Promise<void>((resolve) => { notifySourceStarted = resolve })
  const actualRpc = gateway.rpc.bind(gateway)
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    if (args[1] !== 'mobile.queue.take') return actualRpc(...args)
    if (args[0].id !== source.id) return { queues: [] } as never
    notifySourceStarted()
    await sourceResult
    return { queues: threads.map(({ id }) => ({ targetId: 'local', agent: 'codex', threadId: id, sentIds: [id] })) } as never
  })
  const prefsTable = 'desktopModelPrefs'
  const state = useApp.getState
  const defaults = () => modelPrefsOf(state(), 'local', 'codex', null)

  setGateway(gateway)
  try {
    await Promise.all([
      gateway.storageSet('connections', serializeConnections([source, other])),
      gateway.storageSet('active', source.id),
      gateway.storageSet(QUEUE_STORAGE_KEY, JSON.stringify(queued)),
      gateway.storageSet(prefsTable, JSON.stringify({ [other.id]: { codex: otherPrefs } })),
    ])
    state().init()
    await sourceStarted
    await state().activate(other.id)
    await vi.waitFor(() => expect(rpc.mock.calls.some(([conn, method]) =>
      conn.id === other.id && method === 'mobile.queue.take')).toBe(true))
    expect(defaults()).toEqual(otherPrefs)

    returnSourceResult()
    await vi.waitFor(async () => {
      const storedPrefs = JSON.parse(await gateway.storageGet(prefsTable) ?? '{}')
      expect(storedPrefs[source.id]?.codex).toEqual(last)
      expect(storedPrefs[other.id]?.codex).toEqual(otherPrefs)
      expect(JSON.parse(await gateway.storageGet(QUEUE_STORAGE_KEY) ?? '{}')).toEqual({})
    })
    expect(defaults()).toEqual(otherPrefs)
    await state().activate(source.id)
    expect(defaults()).toEqual(last)
  } finally {
    returnSourceResult()
    await state().removeConnection(source.id)
    await state().removeConnection(other.id)
    setGateway(null)
  }
})
