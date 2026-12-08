import { describe, expect, it } from 'vitest'
import { appendComposerSeed } from './terminalComposerModel'

describe('appendComposerSeed', () => {
  it('草稿为空时直接使用选区，去掉末尾空白并保留行首缩进', () => {
    expect(appendComposerSeed('', '  1. 第一项\n  2. 第二项  \n')).toBe('  1. 第一项\n  2. 第二项')
    expect(appendComposerSeed(' \n', 'abc')).toBe('abc')
  })

  it('已有草稿时空一行追加，不覆盖原内容', () => {
    expect(appendComposerSeed('先说明一下\n', '选中的输出')).toBe('先说明一下\n\n选中的输出')
  })

  it('选区只有空白时保持草稿不变', () => {
    expect(appendComposerSeed('草稿', '   \n')).toBe('草稿')
  })
})
