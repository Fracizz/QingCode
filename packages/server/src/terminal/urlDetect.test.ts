import { describe, expect, it } from 'vitest'
import { LocalUrlTracker, URL_LINE_MAX, URL_RECENT_MAX, extractLocalUrls, stripAnsi } from './urlDetect'

const urlsOf = (text: string) => extractLocalUrls(stripAnsi(text)).map((u) => u.url)

describe('stripAnsi', () => {
  it('去掉颜色、光标与 OSC 序列', () => {
    expect(stripAnsi('\x1b[1;32mok\x1b[0m \x1b[2K\x1b[1Gdone')).toBe('ok done')
    expect(stripAnsi('a\x1b]0;title\x07b\x1b]8;;http://x\x1b\\c')).toBe('abc')
    expect(stripAnsi('x\x1b(By')).toBe('xy')
  })
})

describe('extractLocalUrls', () => {
  it('vite 输出（含颜色分段）', () => {
    const line = '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'
    expect(urlsOf(line)).toEqual(['http://localhost:5173/'])
  })

  it('next / webpack / python http.server 常见输出', () => {
    expect(urlsOf('   - Local:        http://localhost:3000')).toEqual(['http://localhost:3000/'])
    expect(urlsOf('  > Network:      http://0.0.0.0:3000')).toEqual(['http://0.0.0.0:3000/'])
    expect(urlsOf('<i> [webpack-dev-server] Project is running at:')).toEqual([])
    expect(urlsOf('<i> [webpack-dev-server] Loopback: http://localhost:8080/, http://[::1]:8080/')).toEqual([
      'http://localhost:8080/',
      'http://[::1]:8080/',
    ])
    expect(urlsOf('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...')).toEqual(['http://0.0.0.0:8000/'])
  })

  it('保留路径与查询，去掉结尾标点、引号、反引号与括号', () => {
    expect(urlsOf('open http://127.0.0.1:4000/docs/index.html?a=1&b=2.')).toEqual(['http://127.0.0.1:4000/docs/index.html?a=1&b=2'])
    expect(urlsOf('see `http://localhost:3000/a`, then "http://localhost:3001/b";')).toEqual([
      'http://localhost:3000/a',
      'http://localhost:3001/b',
    ])
    expect(urlsOf('(http://localhost:3000/x) [http://localhost:3001/y] <http://localhost:3002/z>')).toEqual([
      'http://localhost:3000/x',
      'http://localhost:3001/y',
      'http://localhost:3002/z',
    ])
    expect(urlsOf('http://localhost:3000/wiki/A_(b)')).toEqual(['http://localhost:3000/wiki/A_(b)'])
    expect(urlsOf('端口 http://localhost:3000/，已启动')).toEqual(['http://localhost:3000/'])
    expect(urlsOf('http://localhost:3000.')).toEqual(['http://localhost:3000/'])
  })

  it('支持 https 与大小写不敏感的 host', () => {
    expect(urlsOf('HTTPS://LocalHost:8443/')).toEqual(['https://localhost:8443/'])
  })

  it('必须带有效端口', () => {
    expect(urlsOf('http://localhost/')).toEqual([])
    expect(urlsOf('http://localhost:0/')).toEqual([])
    expect(urlsOf('http://localhost:65536/')).toEqual([])
    expect(urlsOf('http://localhost:123456/')).toEqual([])
    expect(urlsOf('http://localhost:65535/')).toEqual(['http://localhost:65535/'])
  })

  it('非回环地址不匹配', () => {
    expect(urlsOf('http://example.com:3000/')).toEqual([])
    expect(urlsOf('http://192.168.1.5:3000/')).toEqual([])
    expect(urlsOf('http://localhost.evil.com:3000/')).toEqual([])
    expect(urlsOf('http://127.0.0.10:3000/')).toEqual([])
    expect(urlsOf('http://user@localhost:3000/')).toEqual([])
    expect(urlsOf('ftp://localhost:21/')).toEqual([])
    expect(urlsOf('localhost:3000')).toEqual([])
  })

  it('返回 host 与 port 并保留 0.0.0.0', () => {
    expect(extractLocalUrls('http://0.0.0.0:8000/')[0]).toEqual({
      url: 'http://0.0.0.0:8000/',
      host: '0.0.0.0',
      port: 8000,
      key: '0.0.0.0:8000/',
    })
    expect(extractLocalUrls('http://[::1]:5173')[0]).toMatchObject({ host: '[::1]', port: 5173 })
  })
})

describe('LocalUrlTracker', () => {
  it('整行输出里发现新地址，同一地址不重复', () => {
    const t = new LocalUrlTracker()
    expect(t.feed('  Local: http://localhost:5173/\n').map((u) => u.url)).toEqual(['http://localhost:5173/'])
    expect(t.feed('  Local: http://localhost:5173\r\n')).toEqual([])
    expect(t.feed('http://localhost:5173/\n')).toEqual([])
    expect(t.feed('http://localhost:5173/x\n')).toHaveLength(1)
    expect(t.recent()).toEqual(['http://localhost:5173/', 'http://localhost:5173/x'])
  })

  it('分块截断：换行到来前不判定', () => {
    const t = new LocalUrlTracker()
    expect(t.feed('Local: http://local')).toEqual([])
    expect(t.feed('host:51')).toEqual([])
    expect(t.feed('73/')).toEqual([])
    expect(t.feed('\n').map((u) => u.port)).toEqual([5173])
    // 逐字符
    const t2 = new LocalUrlTracker()
    const out = [...'x http://127.0.0.1:3000/a\r\n'].flatMap((ch) => t2.feed(ch))
    expect(out.map((u) => u.url)).toEqual(['http://127.0.0.1:3000/a'])
  })

  it('颜色序列被分块切断也能识别', () => {
    const t = new LocalUrlTracker()
    expect(t.feed('\x1b[36mhttp://localhost:\x1b[')).toEqual([])
    expect(t.feed('1m5173\x1b[22m/\x1b[39m\n').map((u) => u.url)).toEqual(['http://localhost:5173/'])
  })

  it('无换行的超长输出只保留末尾，内存有界', () => {
    const t = new LocalUrlTracker()
    t.feed('x'.repeat(URL_LINE_MAX * 10))
    expect((t as unknown as { pending: string }).pending.length).toBe(URL_LINE_MAX)
    // 地址在被截掉的头部时不会半截匹配
    const t2 = new LocalUrlTracker()
    t2.feed(`http://localhost:3000/${'y'.repeat(URL_LINE_MAX * 2)}`)
    expect(t2.feed('\n')).toEqual([])
  })

  it('最近地址最多 5 个，旧的在前，超出丢最旧', () => {
    const t = new LocalUrlTracker()
    for (let port = 3000; port < 3000 + URL_RECENT_MAX + 2; port++) t.feed(`http://localhost:${port}/\n`)
    expect(t.recent()).toEqual([3002, 3003, 3004, 3005, 3006].map((p) => `http://localhost:${p}/`))
  })

  it('同一块里的多个地址按顺序返回', () => {
    const t = new LocalUrlTracker()
    expect(t.feed('a http://localhost:1111/ b\nc http://localhost:2222/\n').map((u) => u.port)).toEqual([1111, 2222])
  })
})
