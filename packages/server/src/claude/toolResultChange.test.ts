import { describe, expect, it } from 'vitest'
import { DIFF_CHARS, structuredDiff, toolResultChange } from './toolResultChange'

const hunk = { oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: [' a', '-b\r', '+c\r'] }

describe('Claude 编辑结果 → 文件改动', () => {
  it('带真实行号的补丁标记为权威 diff，Edit 没有 type 时按更新处理', () => {
    const diff = '--- a/f\n+++ b/f\n@@ -10,2 +10,2 @@\n a\n-b\n+c'
    expect(toolResultChange({ filePath: 'f', structuredPatch: [hunk] })).toEqual({ path: 'f', kind: 'update', diff, authoritativeDiff: true })
    expect(toolResultChange({ type: 'update', filePath: 'f', structuredPatch: [hunk] })).toMatchObject({ kind: 'update', diff })
  })

  it('新建文件没有补丁，只给类型', () => {
    expect(toolResultChange({ type: 'create', filePath: 'f', structuredPatch: [] })).toEqual({ path: 'f', kind: 'add' })
  })

  it('缺字段或形状不符时不返回改动', () => {
    for (const value of [undefined, null, 'ok', [], {}, { type: 'create' }, { filePath: '' , type: 'create' },
      { filePath: 'f' }, { filePath: 'f', type: 'text' }, { filePath: 'f', structuredPatch: [{ ...hunk, oldStart: -1 }] },
      { filePath: 'f', structuredPatch: [{ ...hunk, lines: ['没有前缀'] }] }]) {
      expect(toolResultChange(value)).toBeUndefined()
    }
    expect(structuredDiff([{ ...hunk, lines: ['+' + 'x'.repeat(DIFF_CHARS)] }], 'f')).toBeUndefined()
  })
})
