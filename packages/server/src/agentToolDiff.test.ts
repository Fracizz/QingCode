import { describe, expect, it } from 'vitest'
import { unifiedDiff } from './agentToolDiff'

const body = (before: string, after: string) => unifiedDiff('a.ts', before, after).split('\n').slice(2)

describe('unifiedDiff', () => {
  it('公共首尾和中间的相同行作为上下文，同一处改动先删后增', () => {
    expect(unifiedDiff('a.ts', 'a\nb\nc\nd\ne', 'a\nB\nB2\nc\nD\ne')).toBe([
      '--- a/a.ts', '+++ b/a.ts', '@@ -1,5 +1,6 @@',
      ' a', '-b', '+B', '+B2', ' c', '-d', '+D', ' e',
    ].join('\n'))
  })

  it('只增、只删和完全相同', () => {
    expect(body('a\nc', 'a\nb\nc')).toEqual(['@@ -1,2 +1,3 @@', ' a', '+b', ' c'])
    expect(body('a\nb\nc', 'a\nc')).toEqual(['@@ -1,3 +1,2 @@', ' a', '-b', ' c'])
    expect(body('a\na', 'a')).toEqual(['@@ -1,2 +1,1 @@', ' a', '-a'])
    expect(body('a\nb', 'a\nb')).toEqual(['@@ -1,2 +1,2 @@', ' a', ' b'])
  })

  it('两侧都以换行结尾时不多出空行，只有一侧时保留差异', () => {
    expect(body('a\nb\n', 'a\nc\n')).toEqual(['@@ -1,2 +1,2 @@', ' a', '-b', '+c'])
    expect(body('a\n', 'a')).toEqual(['@@ -1,2 +1,1 @@', ' a', '-'])
  })

  it('新建文件全是新增行，清空文件全是删除行，空内容不抛错', () => {
    for (const text of ['a\nb', 'a\nb\n']) {
      expect(body('', text)).toEqual(['@@ -1,0 +1,2 @@', '+a', '+b'])
      expect(body(text, '')).toEqual(['@@ -1,2 +1,0 @@', '-a', '-b'])
    }
    expect(body('', '\n')).toEqual(['@@ -1,0 +1,1 @@', '+'])
    expect(unifiedDiff('x', '', '')).toBe('--- a/x\n+++ b/x\n@@ -1,0 +1,0 @@')
  })

  it('CRLF 文本只列出真正改动的行，原样保留行尾', () => {
    expect(body('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n')).toEqual(['@@ -1,3 +1,3 @@', ' a\r', '-b\r', '+B\r', ' c\r'])
  })

  it('随机文本按 diff 还原后与两侧原文一致', () => {
    let seed = 7
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const text = () => Array.from({ length: 1 + random(12) }, () => 'abc'[random(3)]!)
    for (let round = 0; round < 300; round++) {
      const before = text()
      const after = text()
      const [header, ...lines] = body(before.join('\n'), after.join('\n'))
      expect(header).toBe(`@@ -1,${before.length} +1,${after.length} @@`)
      const side = (skip: string) => lines.filter((line) => line[0] !== skip).map((line) => line.slice(1))
      expect(side('+')).toEqual(before)
      expect(side('-')).toEqual(after)
      expect(lines.join('')).not.toMatch(/\+[abc]-/)
    }
  })

  it('中间部分过大时整段删除再新增，公共首尾仍是上下文', () => {
    const lines = (mark: string) => ['head', ...Array.from({ length: 600 }, (_, i) => i % 2 ? 'same' : mark + i), 'tail'].join('\n')
    const out = body(lines('x'), lines('y')).slice(1)
    expect(out[0]).toBe(' head')
    expect(out.slice(1, 600).every((line) => line.startsWith('-'))).toBe(true)
    expect(out.filter((line) => line.startsWith(' '))).toEqual([' head', ' same', ' tail'])
  })
})
