import { expect, it } from 'vitest'
import { changeKindLabel, countDiffLines, diffSelectionQuote, diffTextSelectionQuote, parseUnifiedDiff, selectDiffLine, wholeFileDiff } from './fileDiff'

it('按同一侧引用单行或连续源码，跳过对侧条目并保留代码缩进', () => {
  const rows = parseUnifiedDiff('@@ -7,2 +10,3 @@\n-old\n+++actual\n+  new\n shared')
  const first = selectDiffLine(rows, null, 'new', 2, false)
  expect(diffSelectionQuote('src/a.ts', rows, first, true)).toBe('src/a.ts#L10 (差异中的新版本)\n++actual')
  const range = selectDiffLine(rows, first, 'new', 4, true)
  expect(diffSelectionQuote('src/a.ts', rows, range, true)).toBe('src/a.ts#L10-L12 (差异中的新版本)\n++actual\n  new\nshared')
  const old = selectDiffLine(rows, range, 'old', 1, true)
  expect(diffSelectionQuote('src/a.ts', rows, old, false)).toBe('src/a.ts (差异中的旧版本)\nold')
})

it('元数据没有可选行号，跨 hunk 时从新位置选单行', () => {
  const rows = parseUnifiedDiff('--- a/a.ts\n+++ b/a.ts\n@@ -2 +4 @@\n-old\n+new\n@@ -10 +12 @@\n-other\n+next')
  expect(selectDiffLine(rows, null, 'new', 1, false)).toBeNull()
  const first = selectDiffLine(rows, null, 'new', 4, false)
  const second = selectDiffLine(rows, first, 'new', 7, true)
  expect(diffSelectionQuote('a.ts', rows, second, true)).toBe('a.ts#L12 (差异中的新版本)\nnext')
})

it('去掉了行首空格的空行仍算上下文，后面的行号不会错位', () => {
  const rows = parseUnifiedDiff('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n\n说明')
  expect(rows.map(({ kind, oldLine, newLine }) => [kind, oldLine, newLine])).toEqual([
    ['meta', null, null], ['context', 1, 1], ['context', 2, 2], ['remove', 3, null], ['add', null, 3], ['context', null, null], ['context', null, null],
  ])
})

it('并排划词只引用所选一栏的版本和行号', () => {
  const rows = parseUnifiedDiff('@@ -7,2 +10,2 @@\n-old\n+new\n shared').slice(1)
  const quote = (side?: 'old' | 'new', numbered = true) => diffTextSelectionQuote('a.ts', rows, 'x', numbered, side)
  expect(quote('old')).toBe('a.ts#L7-L8 (差异中的旧版本)\nx')
  expect(quote('new')).toBe('a.ts#L10-L11 (差异中的新版本)\nx')
  expect(quote('new', false)).toBe('a.ts (差异中的新版本)\nx')
  // 不分栏时跨两个版本，没有统一的行号。
  expect(quote()).toBe('a.ts (差异片段)\nx')
  expect(diffTextSelectionQuote('a.ts', rows.slice(0, 1), 'old', true, 'new')).toBe('')
})

it('新建和删除的全文补成 diff，已有标记和其他类型保持原样', () => {
  expect(wholeFileDiff('add', 'a\r\n\r\nb\r\n')).toBe('@@ -0,0 +1,3 @@\n+a\n+\n+b')
  expect(wholeFileDiff('delete', '-a\nb')).toBe('@@ -1,2 +0,0 @@\n--a\n-b')
  expect(countDiffLines(wholeFileDiff('add', '---\ntitle: a\n'))).toEqual({ added: 2, removed: 0 })
  for (const [kind, text] of [['add', ''], ['add', '+a\n+b'], ['update', 'a'], ['add', '--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+a']] as const) {
    expect(wholeFileDiff(kind, text)).toBe(text)
  }
})

it('改动类型兼容各 Agent 的写法，不认识的不显示', () => {
  expect(['add', 'Create', 'update', 'modify', 'overwrite', 'delete', 'remove', 'move', 'rename', 'output', undefined].map(changeKindLabel))
    .toEqual(['新增', '新增', '修改', '修改', '覆盖', '删除', '删除', '移动', '重命名', '', ''])
})
