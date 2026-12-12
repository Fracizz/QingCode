import { describe, expect, it } from 'vitest'
import {
  PROGRAM_STATUS_MAX_BODY_BYTES,
  PROGRAM_STATUS_QUERY_REPLY,
  ProgramStatusTracker,
  createProgramStatusScanner,
  parseProgramStatusBody,
} from './programStatus'

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const osc = (body: string, end = '\x1b\\') => `\x1b]7501;${body}${end}`

describe('parseProgramStatusBody', () => {
  it('识别查询', () => {
    expect(parseProgramStatusBody('?')).toEqual({ type: 'query' })
    expect(parseProgramStatusBody(' ? ')).toEqual({ type: 'query' })
  })

  it('解析根记录的 state/kind/msg', () => {
    expect(parseProgramStatusBody(`state=blocked:kind=permission:msg=${b64('approve Write: a.ts')}`)).toEqual({
      type: 'report',
      report: { id: null, state: 'blocked', kind: 'permission', msg: 'approve Write: a.ts' },
    })
    expect(parseProgramStatusBody('state=working')).toEqual({ type: 'report', report: { id: null, state: 'working' } })
  })

  it('kind 只对 blocked 生效，未知 kind 忽略', () => {
    expect(parseProgramStatusBody('state=working:kind=permission')).toEqual({ type: 'report', report: { id: null, state: 'working' } })
    expect(parseProgramStatusBody('state=blocked:kind=other')).toEqual({ type: 'report', report: { id: null, state: 'blocked' } })
  })

  it('子记录带 id；非法 id 整条作废', () => {
    expect(parseProgramStatusBody('state=working:id=sub/a')).toMatchObject({ report: { id: 'sub/a' } })
    expect(parseProgramStatusBody('state=working:id=bad id!')).toBeNull()
    expect(parseProgramStatusBody(`state=working:id=${'a/'.repeat(9)}a`)).toBeNull()
  })

  it('支持 clear', () => {
    expect(parseProgramStatusBody('state=clear')).toEqual({ type: 'report', report: { id: null, state: 'clear' } })
  })

  it('非法报文返回 null', () => {
    expect(parseProgramStatusBody('')).toBeNull()
    expect(parseProgramStatusBody('progress=3')).toBeNull()
    expect(parseProgramStatusBody('state=sleeping')).toBeNull()
    // msg 的 base64 长度非法（语法不合的键值对会被跳过，但合法字符的坏编码整条作废）
    expect(parseProgramStatusBody('state=idle:msg=abcde')).toBeNull()
    // 解码后含控制字符
    expect(parseProgramStatusBody(`state=idle:msg=${b64('a\x1bb')}`)).toBeNull()
    // 非法 UTF-8
    expect(parseProgramStatusBody(`state=idle:msg=${Buffer.from([0xff, 0xfe]).toString('base64')}`)).toBeNull()
  })

  it('跳过语法不合的键值对，其余照常生效', () => {
    expect(parseProgramStatusBody('state=idle:junk:Bad=1:x=a b')).toEqual({ type: 'report', report: { id: null, state: 'idle' } })
  })

  it('msg 超过解码上限整条作废，超过 200 字截断', () => {
    expect(parseProgramStatusBody(`state=idle:msg=${b64('a'.repeat(2049))}`)).toBeNull()
    const long = parseProgramStatusBody(`state=idle:msg=${b64('好'.repeat(300))}`)
    expect(long).toMatchObject({ report: { msg: '好'.repeat(200) } })
    // 重复键：后面的合法值不能洗白前面的超限值
    expect(parseProgramStatusBody(`state=idle:msg=${'A'.repeat(2733)}:msg=${b64('ok')}`)).toBeNull()
  })

  it('整条超过 4087 字节返回 null', () => {
    expect(parseProgramStatusBody(`state=idle:x=${'a'.repeat(PROGRAM_STATUS_MAX_BODY_BYTES)}`)).toBeNull()
  })
})

describe('createProgramStatusScanner', () => {
  it('ST 与 BEL 终止都能识别', () => {
    const scan = createProgramStatusScanner()
    expect(scan(`${osc('?')}${osc('state=working', '\x07')}`)).toEqual([
      { type: 'query' },
      { type: 'report', report: { id: null, state: 'working' } },
    ])
  })

  it('普通输出没有事件', () => {
    const scan = createProgramStatusScanner()
    expect(scan('hello \x1b[31mred\x1b[0m world')).toEqual([])
    expect(scan('plain')).toEqual([])
  })

  it('任意位置分块都不丢报文', () => {
    const whole = `abc${osc(`state=blocked:kind=question:msg=${b64('answer?')}`)}def${osc('?', '\x07')}`
    const expected = createProgramStatusScanner()(whole)
    expect(expected).toHaveLength(2)
    for (let i = 1; i < whole.length; i++) {
      const scan = createProgramStatusScanner()
      expect([...scan(whole.slice(0, i)), ...scan(whole.slice(i))]).toEqual(expected)
    }
    // 逐字符喂入
    const scan = createProgramStatusScanner()
    const events = [...whole].flatMap((ch) => scan(ch))
    expect(events).toEqual(expected)
  })

  it('超长正文整条丢弃，之后的报文仍可识别', () => {
    const scan = createProgramStatusScanner()
    const events = scan(`${osc(`state=idle:x=${'a'.repeat(PROGRAM_STATUS_MAX_BODY_BYTES + 100)}`)}${osc('state=done')}`)
    expect(events).toEqual([{ type: 'report', report: { id: null, state: 'done' } }])
  })

  it('未终止的超长正文不会无限缓冲', () => {
    const scan = createProgramStatusScanner()
    expect(scan(`\x1b]7501;state=idle:${'a'.repeat(20000)}`)).toEqual([])
    // 之后的合法报文不受影响
    expect(scan(osc('state=idle'))).toEqual([{ type: 'report', report: { id: null, state: 'idle' } }])
  })

  it('CAN 中止当前帧', () => {
    const scan = createProgramStatusScanner()
    expect(scan('\x1b]7501;state=working\x18')).toEqual([])
  })

  it('识别 OSC 133;A 与 ESC c', () => {
    const scan = createProgramStatusScanner()
    expect(scan('\x1b]133;A\x07$ ')).toEqual([{ type: 'prompt-start' }])
    expect(scan('\x1b]133;A;cl=m\x1b\\')).toEqual([{ type: 'prompt-start' }])
    expect(scan('\x1bc')).toEqual([{ type: 'full-reset' }])
    // 133;B、133;AB 不是提示符开始
    expect(scan('\x1b]133;B\x07\x1b]133;AB\x07')).toEqual([])
  })

  it('133;A 与 ESC c 跨分块', () => {
    const scan = createProgramStatusScanner()
    expect(scan('x\x1b]13')).toEqual([])
    expect(scan('3;A')).toEqual([])
    expect(scan('\x07')).toEqual([{ type: 'prompt-start' }])
    expect(scan('y\x1b')).toEqual([])
    expect(scan('c')).toEqual([{ type: 'full-reset' }])
  })
})

describe('ProgramStatusTracker', () => {
  it('根记录变化才报 changed，查询单独标记', () => {
    const t = new ProgramStatusTracker()
    expect(t.feed(osc('?'))).toEqual({ query: true, changed: false, blocked: false })
    expect(t.feed(osc('state=working'))).toEqual({ query: false, changed: true, blocked: false })
    expect(t.feed(osc('state=working'))).toEqual({ query: false, changed: false, blocked: false })
    expect(t.feed(osc(`state=working:msg=${b64('编译中')}`))).toEqual({ query: false, changed: true, blocked: false })
    expect(t.root).toEqual({ state: 'working', msg: '编译中' })
  })

  it('忽略子记录', () => {
    const t = new ProgramStatusTracker()
    expect(t.feed(osc('state=working:id=sub/1'))).toEqual({ query: false, changed: false, blocked: false })
    expect(t.root).toBeNull()
  })

  it('clear 清除根记录；子记录 clear 不影响根记录', () => {
    const t = new ProgramStatusTracker()
    t.feed(osc('state=blocked:kind=auth'))
    expect(t.feed(osc('state=clear:id=sub/1')).changed).toBe(false)
    expect(t.root).toMatchObject({ state: 'blocked', kind: 'auth' })
    expect(t.feed(osc('state=clear')).changed).toBe(true)
    expect(t.root).toBeNull()
    expect(t.feed(osc('state=clear')).changed).toBe(false)
  })

  it('133;A 清除进行中的状态，保留 done/error', () => {
    const t = new ProgramStatusTracker()
    t.feed(osc('state=working'))
    expect(t.feed('\x1b]133;A\x07').changed).toBe(true)
    expect(t.root).toBeNull()
    t.feed(osc('state=done'))
    expect(t.feed('\x1b]133;A\x07').changed).toBe(false)
    expect(t.root).toMatchObject({ state: 'done' })
    t.feed(osc('state=error'))
    expect(t.feed('\x1b]133;A\x07').changed).toBe(false)
  })

  it('ESC c 清除任何状态，包括 done', () => {
    const t = new ProgramStatusTracker()
    t.feed(osc('state=done'))
    expect(t.feed('\x1bc').changed).toBe(true)
    expect(t.root).toBeNull()
  })

  it('同一块里先后出现多条报文，以最后一条为准', () => {
    const t = new ProgramStatusTracker()
    t.feed(`${osc('state=working')}${osc('state=blocked:kind=permission')}`)
    expect(t.root).toEqual({ state: 'blocked', kind: 'permission' })
    expect(t.feed(osc('state=blocked:kind=permission') + osc('state=idle')).blocked).toBe(true)
    expect(t.root).toEqual({ state: 'idle' })
  })
})

describe('PROGRAM_STATUS_QUERY_REPLY', () => {
  it('列出全部状态与 kind，以 ST 结尾', () => {
    expect(PROGRAM_STATUS_QUERY_REPLY).toBe(
      '\x1b]7501;?:states=idle,working,blocked,done,error:kinds=permission,question,auth\x1b\\',
    )
  })
})
