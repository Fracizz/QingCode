import { describe, expect, it } from 'vitest'
import { changedRanges, patchChunks, patchMarks, patchPairs, patchPieces, patchRows, patchText } from './patchModel'

const GIT_DIFF = [
  'diff --git a/a.ts b/a.ts', 'index 123abc..456def 100644', '--- a/a.ts', '+++ b/a.ts',
  '@@ -3,3 +3,3 @@ function run()', ' const a = 1', '-const b = load(a)', '+const b = loadAll(a)', ' return b',
  '\\ No newline at end of file',
].join('\n')

describe('patchRows', () => {
  it('去掉文件头，保留原始序号、行号和末尾说明', () => {
    const rows = patchRows(GIT_DIFF)
    expect(rows.map(({ index, kind, oldLine, newLine }) => [index, kind, oldLine, newLine])).toEqual([
      [4, 'meta', null, null], [5, 'context', 3, 3], [6, 'remove', 4, null], [7, 'add', null, 4], [8, 'context', 5, 5],
      [9, 'meta', null, null],
    ])
    expect(rows.slice(1, 4).map(patchText)).toEqual(['const a = 1', 'const b = load(a)', 'const b = loadAll(a)'])
  })

  it('同一文件的多份补丁依次排列，代码里以 -- 或 ++ 开头的行不会被当成文件头', () => {
    const rows = patchRows(['--- a/x.sql', '+++ b/x.sql', '@@ -1,1 +1,1 @@', '--- 旧注释', '+-- 新注释',
      '--- a/x.sql', '+++ b/x.sql', '@@ -1,0 +1,1 @@', '+++ 计数'].join('\n'))
    expect(rows.map(({ kind, text }) => [kind, text])).toEqual([
      ['meta', '@@ -1,1 +1,1 @@'], ['remove', '--- 旧注释'], ['add', '+-- 新注释'],
      ['meta', '@@ -1,0 +1,1 @@'], ['add', '+++ 计数'],
    ])
  })

  it('没有 hunk 头的文本原样保留', () => {
    expect(patchRows('普通输出\n第二行').map(({ kind, text }) => [kind, text])).toEqual([['context', '普通输出'], ['context', '第二行']])
    expect(patchText(patchRows('普通输出')[0]!)).toBe('普通输出')
    expect(patchRows('')).toEqual([])
  })
})

it('并排时按先后配对，多出的行另一侧留空', () => {
  const rows = patchRows('@@ -1,3 +1,2 @@\n-a\n-b\n+c\n d\n@@ -9,0 +9,1 @@\n+e')
  expect(patchPairs(rows).map(({ left, right, meta }) => meta ? meta.text : [left?.text, right?.text])).toEqual([
    '@@ -1,3 +1,2 @@', ['-a', '+c'], ['-b', undefined], [' d', ' d'], '@@ -9,0 +9,1 @@', [undefined, '+e'],
  ])
})

describe('changedRanges', () => {
  it('只标出变化的完整单词', () => {
    const before = 'const b = load(a)', after = 'const b = loadAll(a)'
    const ranges = changedRanges(before, after)!
    expect(before.slice(...ranges.before)).toBe('load')
    expect(after.slice(...ranges.after)).toBe('loadAll')
  })

  it('纯插入时旧行没有区间', () => {
    const ranges = changedRanges('call(a)', 'call(a, b)')!
    expect('call(a)'.slice(...ranges.before)).toBe('')
    expect('call(a, b)'.slice(...ranges.after)).toBe(', b')
  })

  it('两行差别很大时不标', () => {
    expect(changedRanges('return user.name', 'throw new Error(message)')).toBeNull()
  })

  it('不拆开表情等双码元字符', () => {
    const ranges = changedRanges('状态：已经完成 😀', '状态：已经完成 😁')!
    expect('状态：已经完成 😀'.slice(...ranges.before)).toBe('😀')
    expect('状态：已经完成 😁'.slice(...ranges.after)).toBe('😁')
  })
})

it('按 hunk 和新旧两侧分段着色', () => {
  const rows = patchRows('@@ -1,2 +1,2 @@\n a\n-b\n+c\n@@ -9,1 +9,2 @@\n d\n+e')
  expect(patchChunks(rows).map(({ code }) => code)).toEqual(['a\nb', 'a\nc', 'd\ne'])
})

it('行内片段同时按着色和变化区间切开，对不上的着色结果被忽略', () => {
  const rows = patchRows('@@ -1,1 +1,1 @@\n-let total = 1\n+let total = 2')
  const marks = patchMarks(rows)
  const added = rows[2]!
  expect(patchPieces(patchText(added), ['let', ' total = ', '2'], marks.get(added.index))).toEqual([
    { text: 'let', token: 0, changed: false }, { text: ' total = ', token: 1, changed: false }, { text: '2', token: 2, changed: true },
  ])
  expect(patchPieces('abc', ['ab'], [1, 2])).toEqual([
    { text: 'a', changed: false }, { text: 'b', changed: true }, { text: 'c', changed: false },
  ])
})
