import { expect, it } from 'vitest'
import type { ItemView } from './conversationState'
import { countToolSteps, toolStepLabels, toolTargetLabel } from './toolSteps'

const tool = (name: string, target?: string, type = 'dynamicToolCall'): ItemView =>
  ({ kind: 'other', id: `${name}-${target}`, type, summary: name, status: 'completed', toolDetails: { name, result: '', ...(target ? { target } : {}) } })
const command = (explore?: { reads: string[]; searches: number }): ItemView =>
  ({ kind: 'command', id: 'c', command: 'x', output: '', status: 'completed', ...(explore ? { explore } : {}) })
const labels = (items: ItemView[]) => toolStepLabels(countToolSteps(items))

it('按工具名归类，三种 Agent 的大小写写法一致，同一文件只算一次', () => {
  expect(labels([
    tool('Read', 'D:\\repo\\a.ts'), tool('read', 'd:/repo/a.ts'), tool('Read', '/repo/b.ts'),
    tool('Grep', 'foo'), tool('find', '/repo'), tool('WebFetch', 'https://example.com'),
    tool('catalog · search', undefined, 'mcpToolCall'), tool('mcp__catalog__get'), tool('Agent'), tool('TodoWrite'),
  ])).toEqual(['读取了 2 个文件', '搜索了 2 次', '查阅了 1 次网页', '调用了 2 次 MCP 工具', '委派了 1 个子代理', '1 个其他步骤'])
})

it('没有操作对象的读取逐次计数，Codex 的网页搜索和看图按类型归类', () => {
  expect(labels([tool('Read'), tool('Read'), { kind: 'other', id: 'i', type: 'imageView', summary: '' },
    { kind: 'other', id: 'w', type: 'webSearch', summary: 'query' }])).toEqual(['读取了 3 个文件', '查阅了 1 次网页'])
})

it('只在查阅的命令计入读取和搜索，其余仍算命令', () => {
  expect(countToolSteps([command({ reads: ['a.ts', 'b.ts'], searches: 1 }), command({ reads: ['a.ts'], searches: 0 }), command()]))
    .toMatchObject({ read: 2, search: 1, command: 1 })
})

it('项目内的路径只显示相对部分，其他内容保持原样', () => {
  expect(toolTargetLabel('D:\\Repo\\src\\a.ts', 'd:/repo')).toBe('src\\a.ts')
  expect(toolTargetLabel('/repo/src/a.ts', '/repo/')).toBe('src/a.ts')
  expect(toolTargetLabel('/repository/a.ts', '/repo')).toBe('/repository/a.ts')
  expect(toolTargetLabel('TODO', '/repo')).toBe('TODO')
  expect(toolTargetLabel(undefined, '/repo')).toBeUndefined()
})
