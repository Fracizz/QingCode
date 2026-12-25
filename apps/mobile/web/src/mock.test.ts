// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { createGateway } from './client'
import { parseConnections } from './state'

afterEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/')
})

it('设备预览刷新后保留选择和并行回复，不改普通预览的连接和账户', async () => {
  const regular = createGateway()
  await regular.storageSet('connections', 'original')
  history.replaceState(null, '', '/?mock=devices')
  const preview = createGateway()
  const connections = parseConnections(await preview.storageGet('connections'))
  const [paired, pc, win, ubuntu, slow, offline] = connections
  expect(paired?.linkedNode).toBe(pc?.accountNode)
  expect(connections.slice(1).map((item) => item.name)).toEqual(['COM-XF', 'WinDev', 'Ubuntu', 'MINI-PC', 'MacBook'])
  expect(await preview.storageGet('active')).toBe(ubuntu!.id)
  expect(await preview.storageGet('account')).toBeTruthy()
  await preview.storageSet('active', win!.id)

  const reloaded = createGateway()
  expect(await reloaded.storageGet('active')).toBe(win!.id)
  const activity = await Promise.all([paired!, win!, ubuntu!, slow!].map((conn) => reloaded.rpc(conn, 'server.req', {
    targetId: 'local', method: 'codex.status', params: { agent: 'codex', chatActivity: 'all' },
  })))
  expect(activity).toEqual([false, true, true, false].map((chatActive) => ({ chatActive })))
  expect((await reloaded.probe(slow!.host, slow!.port, slow!.fp)).rttMs).toBeGreaterThan(300)
  await expect(reloaded.probe(offline!.host, offline!.port, offline!.fp)).rejects.toMatchObject({ code: 'network' })
  await expect(reloaded.openEvents(offline!)).rejects.toMatchObject({ code: 'network' })
  history.replaceState(null, '', '/?mock=idle')
  const idle = createGateway()
  expect(await idle.storageGet('active')).toBe(paired!.id)
  expect(await idle.rpc(win!, 'server.req', {
    targetId: 'local', method: 'codex.status', params: { agent: 'codex', chatActivity: 'all' },
  })).toEqual({ chatActive: false })
  history.replaceState(null, '', '/')
  const normal = createGateway()
  expect(await normal.storageGet('connections')).toBe('original')
  expect(await normal.storageGet('account')).toBeNull()
})
