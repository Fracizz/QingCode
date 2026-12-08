import { describe, expect, it } from 'vitest'
import { OSC52_MAX_BYTES, parseOsc52 } from './terminalClipboard'

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))

describe('parseOsc52', () => {
  it('解码写入剪贴板的 UTF-8 文本，选择区可省略', () => {
    expect(parseOsc52(`c;${b64('/commit-push all，更新到 prod test环境。')}`)).toBe('/commit-push all，更新到 prod test环境。')
    expect(parseOsc52(`;${b64('hi')}`)).toBe('hi')
  })

  it('查询、清空与非法内容不处理', () => {
    expect(parseOsc52('c;?')).toBeNull()
    expect(parseOsc52('c;')).toBeNull()
    expect(parseOsc52('c;@@@')).toBeNull()
    expect(parseOsc52('x;aGk=')).toBeNull()
    expect(parseOsc52('aGk=')).toBeNull()
    // 非法 UTF-8
    expect(parseOsc52('c;/w==')).toBeNull()
    expect(parseOsc52(`c;${'A'.repeat(Math.ceil(OSC52_MAX_BYTES * 4 / 3) + 8)}`)).toBeNull()
  })
})
