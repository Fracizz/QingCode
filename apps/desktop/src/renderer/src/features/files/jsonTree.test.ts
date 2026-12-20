import { describe, expect, it } from 'vitest'
import { JsonParseError, jsonStringValue, parseJsonLines, parseJsonTree } from './jsonTree'

function failure(run: () => unknown): JsonParseError {
  try {
    run()
  } catch (error) {
    if (error instanceof JsonParseError) return error
    throw error
  }
  throw new Error('应解析失败')
}

describe('parseJsonTree', () => {
  it('数字按原文保留，大整数和小数位不变', () => {
    const numbers = ['9007199254740993', '-123456789012345678901234567890', '1.10', '1E+400', '-0']
    expect(parseJsonTree(`[${numbers.join(', ')}]`)).toEqual({
      kind: 'array', entries: numbers.map((text, index) => ({ key: String(index), value: { kind: 'number', text } })),
    })
  })

  it('保留键的顺序和重复键，识别全部类型', () => {
    expect(parseJsonTree('\uFEFF {"10":true, "2":null,\n"a\\u4e2d":"x\\ny","2":{},"b":[]} ')).toEqual({
      kind: 'object',
      entries: [
        { key: '10', value: { kind: 'boolean', text: 'true' } },
        { key: '2', value: { kind: 'null', text: 'null' } },
        { key: 'a中', value: { kind: 'string', text: '"x\\ny"' } },
        { key: '2', value: { kind: 'object', entries: [] } },
        { key: 'b', value: { kind: 'array', entries: [] } },
      ],
    })
    expect(jsonStringValue('"x\\ny"')).toBe('x\ny')
  })

  it.each([
    ['{"a": 1,\n  "b": }', 2, 8, 'syntax'],
    ['[1, 2,]', 1, 7, 'syntax'],
    ['{"a" 1}', 1, 6, 'syntax'],
    ['{} {}', 1, 4, 'syntax'],
    ['"未闭合', 1, 5, 'syntax'],
    ['"\\x"', 1, 2, 'syntax'],
    ['[01]', 1, 3, 'syntax'],
    ['', 1, 1, 'syntax'],
    ['{\n  // 说明\n  "a": 1\n}', 2, 3, 'comment'],
    ['{"a": 1 /* 说明 */}', 1, 9, 'comment'],
    ['['.repeat(100_000), 1, 1002, 'depth'],
  ])('解析失败给出位置 %#', (text, line, column, reason) => {
    expect(failure(() => parseJsonTree(text))).toMatchObject({ line, column, reason })
  })

  it('与 JSON.parse 对合法性的判断一致', () => {
    for (const text of ['1', ' "a" ', '[[],{}]', '-', '.5', '1.', '+1', 'nul', 'nullx', '[1 2]', '{"a":1,}', '"\t"', '[,]', '1e5']) {
      let valid = true
      try { JSON.parse(text) } catch { valid = false }
      let parsed = true
      try { parseJsonTree(text) } catch { parsed = false }
      expect([text, parsed]).toEqual([text, valid])
    }
  })
})

describe('parseJsonLines', () => {
  it('每行一条记录，以行号为键并跳过空行', () => {
    expect(parseJsonLines('{"id":9007199254740993}\r\n\n[]\n')).toEqual({
      kind: 'array',
      entries: [
        { key: '1', value: { kind: 'object', entries: [{ key: 'id', value: { kind: 'number', text: '9007199254740993' } }] } },
        { key: '3', value: { kind: 'array', entries: [] } },
      ],
    })
  })

  it('无效的行保留原文，全都无效时报告第一处错误，未完整加载时略过不完整的末行', () => {
    const text = '{"a":1}\n {"a":\r'
    expect(parseJsonLines(text)).toMatchObject({ entries: [{ key: '1' }, { key: '2', value: { kind: 'invalid', text: '{"a":' } }] })
    expect(parseJsonLines(text, true)).toEqual(parseJsonLines('{"a":1}'))
    expect(failure(() => parseJsonLines('\n{"a":\n{'))).toMatchObject({ line: 2, column: 6 })
    expect(failure(() => parseJsonLines('{\n{', true))).toMatchObject({ line: 1 })
  })
})
