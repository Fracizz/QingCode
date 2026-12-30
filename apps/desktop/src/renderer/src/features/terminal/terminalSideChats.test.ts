import { beforeEach, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as { method: string; params: Record<string, unknown> }[])
vi.mock('../workspace/serverCall', () => ({
  serverCall: vi.fn(async (_targetId: string, method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    if (method === 'term.open') {
      return { termId: params.termId, cwd: params.cwd, startedAt: 1, alive: true, terminalChat: true,
        agent: { kind: 'claude', sessionId: 'branch', from: 'main', fork: true } }
    }
    return {}
  }),
}))

const { currentTerminalSideKey, terminalSideScope, useTerminalSideChats } = await import('./terminalSideChats')
const { useTerminalDock } = await import('./dockState')
const { serverCall } = await import('../workspace/serverCall')

beforeEach(() => {
  calls.length = 0
  useTerminalSideChats.setState({ chats: {}, active: {} })
})

it('从主会话分出 Claude 终端，归属侧聊作用域，再次打开只追加草稿', async () => {
  const request = { targetId: 'local', cwd: '/p', parent: 'main', draft: '追问', send: true as const }
  await useTerminalSideChats.getState().open('owner', request)
  const open = calls.find((call) => call.method === 'term.open')!
  expect(open.params.agent).toMatchObject({ kind: 'claude', from: 'main', fork: true })
  const chat = useTerminalSideChats.getState().chats.owner!
  expect(chat).toMatchObject({ open: true, opening: false, seed: { text: '追问', send: true } })
  expect(useTerminalDock.getState().owners.local?.[chat.info!.termId]).toBe(terminalSideScope('owner'))

  useTerminalSideChats.getState().collapse('owner')
  await useTerminalSideChats.getState().open('owner', { ...request, draft: '第二条' })
  expect(calls.filter((call) => call.method === 'term.open')).toHaveLength(1)
  expect(useTerminalSideChats.getState().chats.owner).toMatchObject({ open: true, seed: { text: '第二条' } })

  expect(await useTerminalSideChats.getState().end('owner')).toBe(true)
  expect(calls.at(-1)).toMatchObject({ method: 'term.close', params: { termId: chat.info!.termId } })
  expect(useTerminalSideChats.getState().chats.owner).toBeUndefined()
})

it('分支建好前连续移来的消息合并保留，重名图片改名；创建失败后重试仍带上', async () => {
  const request = { targetId: 'local', cwd: '/p', parent: 'main', send: true as const }
  vi.mocked(serverCall).mockRejectedValueOnce(new Error('offline'))
  const { open } = useTerminalSideChats.getState()
  const first = open('owner', { ...request, draft: '[image.png] 第一条', draftFiles: ['/a/image.png'] })
  await open('owner', { ...request, draft: '[image.png] 第二条', draftFiles: ['/b/image.png'] })
  await first
  const seed = {
    text: '[image.png] 第一条\n\n[image-2.png] 第二条', send: true,
    files: [{ name: 'image.png', path: '/a/image.png' }, { name: 'image-2.png', path: '/b/image.png' }],
  }
  const failed = useTerminalSideChats.getState().chats.owner!
  expect(failed.error).toBeTruthy()
  expect(failed.seed).toMatchObject(seed)

  await open('owner', { targetId: 'local', cwd: '/p', parent: 'main' })
  const retried = useTerminalSideChats.getState().chats.owner!
  expect(retried.info).toBeDefined()
  expect(retried.seed).toMatchObject(seed)
  // 分支建好后由侧聊输入框接手，新消息不再与已填入的内容合并。
  await open('owner', { ...request, draftFiles: ['/c/only.png'] })
  expect(useTerminalSideChats.getState().chats.owner!.seed).toMatchObject({ text: '', files: [{ name: 'only.png', path: '/c/only.png' }] })
})

it('从较早内容提问时只继承到该轮，创建失败后重试沿用同一位置', async () => {
  const forkAt = '10000000-0000-4000-8000-000000000000'
  vi.mocked(serverCall).mockRejectedValueOnce(new Error('offline'))
  const { open } = useTerminalSideChats.getState()
  await open('owner', { targetId: 'local', cwd: '/p', parent: 'main', forkAt, draft: '追问' })
  await open('owner', { targetId: 'local', cwd: '/p', parent: 'main' })
  expect(calls.find((call) => call.method === 'term.open')!.params.agent).toMatchObject({ from: 'main', fork: true, forkAt })
})

it('划词引用与正文分开保存，分支建好前连续引用合并保留', async () => {
  const request = { targetId: 'local', cwd: '/p', parent: 'main' }
  const { open } = useTerminalSideChats.getState()
  const first = open('owner', { ...request, quote: '第一段\n第二行' })
  await open('owner', { ...request, quote: '第二段' })
  await first
  expect(useTerminalSideChats.getState().chats.owner!.seed).toMatchObject({
    text: '', annotations: [{ quote: '第一段\n第二行', comment: '' }, { quote: '第二段', comment: '' }],
  })
})

it('「侧边栏继续」每次另开一个侧聊，关闭当前或后台标签只结束指定终端', async () => {
  const request = { targetId: 'local', cwd: '/p', parent: 'main', send: true as const, add: true as const }
  const store = useTerminalSideChats.getState
  await store().open('owner', { ...request, draft: '第一条' })
  await store().open('owner', { ...request, draft: '第二条' })
  await store().open('owner', { ...request, draft: '第三条' })
  expect(calls.filter((call) => call.method === 'term.open')).toHaveLength(3)
  const keys = Object.keys(store().chats)
  expect(keys.map((key) => store().chats[key]!.label)).toEqual(['第一条', '第二条', '第三条'])
  expect(keys.map((key) => store().chats[key]!.open)).toEqual([false, false, true])

  // 前两条仍等着自动发送，发出后才可以卸下视图。
  expect(store().chats[keys[0]!]!.awaitingSend).toBe(true)
  store().chats[keys[0]!]!.seed!.onSettled!()
  expect(store().chats[keys[0]!]!.awaitingSend).toBeUndefined()

  store().select(keys[1]!)
  expect(keys.map((key) => store().chats[key]!.open)).toEqual([false, true, false])
  const { termId } = store().chats[keys[1]!]!.info!
  await store().end(keys[1]!)
  expect(calls.at(-1)).toMatchObject({ method: 'term.close', params: { termId } })
  expect(currentTerminalSideKey(store(), 'owner')).toBe(keys[2])
  expect(store().chats[keys[2]!]!.open).toBe(true)
  expect(store().chats[keys[0]!]!.open).toBe(false)

  const backgroundTerm = store().chats[keys[0]!]!.info!.termId
  await store().end(keys[0]!)
  expect(calls.at(-1)).toMatchObject({ method: 'term.close', params: { termId: backgroundTerm } })
  expect(currentTerminalSideKey(store(), 'owner')).toBe(keys[2])
  expect(store().chats[keys[2]!]!.open).toBe(true)
})

it('另开的侧聊创建失败时沿用同一个重试，不留下失败的标签', async () => {
  const request = { targetId: 'local', cwd: '/p', parent: 'main', add: true as const }
  vi.mocked(serverCall).mockRejectedValueOnce(new Error('offline'))
  const store = useTerminalSideChats.getState
  await store().open('owner', request)
  expect(Object.values(store().chats)[0]!.error).toBeTruthy()
  await store().open('owner', request)
  expect(Object.values(store().chats)).toHaveLength(1)
  expect(Object.values(store().chats)[0]!.info).toBeDefined()
})
