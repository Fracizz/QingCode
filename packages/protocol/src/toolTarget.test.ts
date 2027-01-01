import { expect, it } from 'vitest'
import { toolArguments, toolTarget } from './toolTarget'

it('按说明力取一个参数，搜索优先显示匹配内容', () => {
  expect(toolTarget({ file_path: '/repo/a.ts', offset: 10 })).toBe('/repo/a.ts')
  expect(toolTarget({ path: '/repo', pattern: 'foo' })).toBe('foo')
  expect(toolTarget({ query: '  ', url: 'https://example.com' })).toBe('https://example.com')
})

it('只取首行并限制长度，没有可用参数时不返回', () => {
  expect(toolTarget({ description: '第一行\n第二行' })).toBe('第一行')
  expect(toolTarget({ query: 'x'.repeat(500) })).toHaveLength(200)
  for (const args of [null, undefined, 'text', ['a'], {}, { path: 3 }]) expect(toolTarget(args)).toBeUndefined()
})

it('列出操作对象以外的简短参数，跳过对象、数组和空值', () => {
  expect(toolArguments({ path: '/repo', pattern: 'foo', limit: 5, multiline: true, edits: [1], nested: {}, empty: ' ', text: 'a\n b' }))
    .toEqual([['path', '/repo'], ['limit', '5'], ['multiline', 'true'], ['text', 'a b']])
  for (const args of [null, 'text', ['a'], { query: 'x' }]) expect(toolArguments(args)).toEqual([])
})
