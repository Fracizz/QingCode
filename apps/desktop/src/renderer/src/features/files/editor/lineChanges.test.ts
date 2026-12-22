import { Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { lineChanges, MAX_DIFF_LENGTH } from './lineChanges'

const changes = (original: string, current: string) =>
  lineChanges(Text.of(original.split('\n')), Text.of(current.split('\n')))
const deleted = (line: number, count: number, after = false) => ({ kind: 'deleted', line, after, count })

describe('lineChanges', () => {
  it.each([
    ['内容相同', 'a\nb\n', 'a\nb\n', []],
    ['中间新增', 'a\nb\n', 'a\nx\ny\nb\n', [{ kind: 'added', from: 2, to: 3 }]],
    ['开头新增', 'a\nb\n', 'x\na\nb\n', [{ kind: 'added', from: 1, to: 1 }]],
    ['末尾新增', 'a\n', 'a\nx\n', [{ kind: 'added', from: 2, to: 2 }]],
    ['末尾没有换行时新增', 'a', 'a\nx\ny', [{ kind: 'added', from: 2, to: 3 }]],
    ['修改', 'a\nb\nc\n', 'a\nB\nc\n', [{ kind: 'modified', from: 2, to: 2 }]],
    ['修改并增加行', 'a\nfoo\nc\n', 'a\nbar\nbaz\nc\n', [{ kind: 'modified', from: 2, to: 3 }]],
    ['删除开头', 'x\ny\na\nb\n', 'a\nb\n', [deleted(1, 2)]],
    ['删除中间', 'a\nx\nb\n', 'a\nb\n', [deleted(2, 1)]],
    ['删除末尾', 'a\nx\ny\n', 'a\n', [deleted(2, 2)]],
    ['末尾没有换行时删除末尾', 'a\nx\ny', 'a', [deleted(1, 2, true)]],
    ['新文件为空', 'a\nb', '', [deleted(1, 2)]],
    ['清空带换行结尾的文件', 'a\nb\n', '', [deleted(1, 2)]],
    ['HEAD 为空文件', '', 'a\nb', [{ kind: 'added', from: 1, to: 2 }]],
    ['HEAD 为空文件，新内容以换行结尾', '', 'a\nb\n', [{ kind: 'added', from: 1, to: 2 }]],
    ['两边都为空', '', '', []],
    ['首行为空时删除开头的空行', '\n\nb', '\nb', [deleted(2, 1)]],
    ['首行为空时在开头新增空行', '\nb\n', '\n\nb\n', [{ kind: 'added', from: 2, to: 2 }]],
    ['首行为空时在开头新增多行', '\nb', '\na\n\nb', [{ kind: 'added', from: 2, to: 3 }]],
  ])('%s', (_name, original, current, expected) => {
    expect(changes(original, current)).toEqual(expected)
  })

  it('多处改动各自标记', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 行内容`)
    const next = [...lines]
    next[1] = '改过的第二行'
    next.splice(9, 0, '插入的行')
    next.splice(15, 2)
    expect(changes(lines.join('\n'), next.join('\n'))).toEqual([
      { kind: 'modified', from: 2, to: 2 }, { kind: 'added', from: 10, to: 10 }, deleted(16, 2),
    ])
  })

  it('超过长度上限时不计算', () => {
    expect(changes('a', 'b'.repeat(MAX_DIFF_LENGTH + 1))).toEqual([])
  })
})
