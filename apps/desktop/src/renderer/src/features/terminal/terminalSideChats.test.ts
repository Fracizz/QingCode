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

const { terminalSideScope, useTerminalSideChats } = await import('./terminalSideChats')
const { useTerminalDock } = await import('./dockState')

beforeEach(() => {
  calls.length = 0
  useTerminalSideChats.setState({ chats: {} })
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
