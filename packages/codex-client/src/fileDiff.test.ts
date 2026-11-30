import { expect, it } from 'vitest'
import { diffSelectionQuote, parseUnifiedDiff, selectDiffLine } from './fileDiff'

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
