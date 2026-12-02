import { expect, it, vi } from 'vitest'
import { MobileQueueRelay, type RelayRequest } from '../../../desktop/src/backend/mobile/queue'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { selectedQueuedSends, useApp } from './store'

it('前台提前交接，后台换网后续交，重复收回拿到同一份回执', async () => {
  const conn = {
    id: 'early-relay', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const address = { targetId: 'local', agent: 'codex', threadId: 't-demo' } as const
  const device = 'phone'
  const gateway = createGateway()
  const opened = vi.spyOn(gateway, 'openEvents')
  const actualRpc = gateway.rpc.bind(gateway)
  const state = useApp.getState
  const queue = () => selectedQueuedSends(state()) ?? []
  const sends: string[] = []
  const putIds: string[] = []
  const taken: string[] = []
  const acknowledged: string[] = []
  const desktop = new MobileQueueRelay({
    notify: () => {},
    send: async ({ params }) => {
      const args = params.msg.params as { input: { text: string }[] }
      sends.push(args.input[0]!.text)
      return { result: { turn: { id: 'desktop-' + sends.length, status: 'completed' } } }
    },
  })
  let loseFirstPut = false
  let loseNextTake = false
  let finishFirstPut: (() => void) | undefined
  let holdSettings: Promise<void> | undefined
  let releaseSettings: (() => void) | undefined
  const disconnected = () => Object.assign(new Error('连接已断开'), { code: 'network' })
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'mobile.agents') {
      const queueSession = desktop.sessionFor(device)
      const settings = { ...await actualRpc(...args) as object, backgroundQueue: true, queueSession }
      await holdSettings
      return settings as never
    }
    if (method === 'mobile.queue.put') {
      const { session, id, request, running, activeTurnId } = params as {
        session: string; id: string; request: RelayRequest; running: boolean; activeTurnId: string
      }
      putIds.push(id)
      expect(desktop.put(device, address, { id, request }, running, activeTurnId, session)).toBe(true)
      if (loseFirstPut) {
        loseFirstPut = false
        await new Promise<void>((resolve) => { finishFirstPut = resolve })
        throw disconnected()
      }
      return { ok: true } as never
    }
    if (method === 'mobile.queue.take') {
      const { session } = params as { session?: string }
      if (!session) return { queues: await desktop.take(device) } as never
      taken.push(session)
      const receipt = await desktop.takeSession(device, session)
      if (loseNextTake) {
        loseNextTake = false
        throw disconnected()
      }
      return receipt as never
    }
    if (method === 'mobile.queue.ack') {
      const { session } = params as { session: string }
      acknowledged.push(session)
      desktop.acknowledge(device, session)
      return { ok: true } as never
    }
    return actualRpc(...args)
  })
  const advance = async <T>(task: Promise<T>, ms = 150): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  setGateway(gateway)
  try {
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
    ]))
    state().init()
    await vi.advanceTimersByTimeAsync(300)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await expect(advance(state().openThread(address.threadId, address.agent))).resolves.toBe(true)
    await expect(advance(state().send('当前轮次'), 30)).resolves.toBe(true)
    const activeTurnId = state().sessions['codex:local']?.state.threads['t-demo']?.activeTurnId
    expect(activeTurnId).toBeTruthy()

    loseFirstPut = true
    await expect(advance(state().send('队列一'), 30)).resolves.toBe(true)
    expect(finishFirstPut).toBeTypeOf('function')
    await expect(advance(state().send('队列二'), 30)).resolves.toBe(true)
    const [first, second] = queue()
    expect(putIds).toEqual([first!.id])

    window.__qnPause?.()
    window.__qnNetworkLost?.()
    finishFirstPut?.()
    await vi.advanceTimersByTimeAsync(30)
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(putIds).toEqual([first!.id, first!.id, second!.id])
    desktop.onNotification(address.targetId, address.agent, { method: 'turn/completed', params: {
      threadId: address.threadId, turn: { id: activeTurnId, status: 'completed' },
    } })
    await vi.advanceTimersByTimeAsync(100)
    expect(sends).toEqual(['队列一', '队列二'])

    loseNextTake = true
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(350)
    expect(taken).toEqual([first!.relaySession])
    window.__qnPause?.()
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(550)
    expect(queue()).toEqual([])
    expect(taken).toEqual([first!.relaySession, first!.relaySession])
    expect(acknowledged).toEqual([first!.relaySession])

    // 用户前台编辑时先把队列收回，点击保存后更新后的正文再交给电脑。
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(350)
    await expect(advance(state().send('下一轮'), 30)).resolves.toBe(true)
    const waitingTurn = state().sessions['codex:local']?.state.threads['t-demo']?.activeTurnId
    expect(waitingTurn).toBeTruthy()
    desktop.onNotification(address.targetId, address.agent, { method: 'turn/started', params: {
      threadId: address.threadId, turn: { id: waitingTurn },
    } })
    await expect(advance(state().send('修改前'), 30)).resolves.toBe(true)
    const edited = queue()[0]!
    expect(edited.relayAccepted).toBe(true)
    const release = await advance(Promise.resolve(state().beginQueuedEdit(edited.id)))
    expect(release).toBeTypeOf('function')
    expect(queue()[0]?.relayPending).toBeUndefined()
    await expect(advance(state().editQueuedSend(edited.id, '修改后'))).resolves.toBe(true)
    release?.()
    await vi.advanceTimersByTimeAsync(90)
    expect(queue()[0]).toMatchObject({ text: '修改后', relayAccepted: true })
    expect(queue()[0]?.relaySession).not.toBe(edited.relaySession)

    const accepted = queue()[0]!
    expect(sends).toEqual(['队列一', '队列二'])
    window.__qnPause?.()
    desktop.onNotification(address.targetId, address.agent, { method: 'turn/completed', params: {
      threadId: address.threadId, turn: { id: waitingTurn, status: 'completed' },
    } })
    await vi.advanceTimersByTimeAsync(100)
    expect(sends).toEqual(['队列一', '队列二', '修改后'])

    // 锁屏时错过进度通知，解锁后回执早于携带旧代发会话的设置回包。
    holdSettings = new Promise<void>((resolve) => { releaseSettings = resolve })
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(350)
    expect(queue()).toEqual([])
    expect(acknowledged).toContain(accepted.relaySession)
    const nextSession = desktop.sessionFor(device)
    expect(nextSession).not.toBe(accepted.relaySession)
    expect(state().agentSettings?.queueSession).toBe(nextSession)
    releaseSettings?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(state().agentSettings?.queueSession).toBe(nextSession)
  } finally {
    finishFirstPut?.()
    releaseSettings?.()
    await advance(state().removeConnection(conn.id))
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
