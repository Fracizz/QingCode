import { expect, it } from 'vitest'
import type { ItemView } from './conversationState'
import { runningCommand } from './turnDiagnostics'

const command = (id: string, text: string, status = 'inProgress'): ItemView => ({ kind: 'command', id, command: text, output: '', status })
const running = (...items: ItemView[]) => runningCommand(items, items.map(({ id }) => id))

it('取本轮最新一步正在运行的命令，压成一行', () => {
  expect(running(command('a', ' pnpm test &&\n  pnpm build '))).toBe('pnpm test && pnpm build')
  // 并行命令里后发起的先结束。用户引导、后台通知和提示不是步骤。
  expect(running(command('a', 'build'), command('b', 'ls', 'completed'), { kind: 'user', id: 'u', text: '' },
    { kind: 'backgroundTask', id: 't', status: 'completed', summary: '', result: '' }, { kind: 'notice', id: 'n', text: '' })).toBe('build')
})

it('没有运行中的命令、最新一步不是命令或不属于本轮时不显示', () => {
  expect(running(command('a', 'ls', 'completed'))).toBeUndefined()
  expect(running(command('a', 'ls'), { kind: 'reasoning', id: 'r', summary: '', streaming: true })).toBeUndefined()
  expect(running(command('a', '  '))).toBeUndefined()
  expect(runningCommand([command('a', 'ls')], ['b'])).toBeUndefined()
  expect(runningCommand([command('a', 'ls')], undefined)).toBeUndefined()
})
