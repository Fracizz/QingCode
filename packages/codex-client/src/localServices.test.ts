import { describe, expect, it } from 'vitest'
import type { ItemView } from './conversationState'
import { conversationServiceUrls, localServices } from './localServices'

const command = (output: string, rest: Partial<Extract<ItemView, { kind: 'command' }>> = {}): ItemView =>
  ({ kind: 'command', id: 'c', command: 'pnpm dev', output, status: 'completed', exitCode: 0, ...rest })

describe('localServices', () => {
  it('同一端口合并，根路径优先，其次页面，最后接口', () => {
    expect(localServices(['http://127.0.0.1:7783/api', 'http://localhost:7783/', 'http://127.0.0.1:7783/api/users']))
      .toEqual([{ url: 'http://localhost:7783/', label: 'localhost:7783' }])
    expect(localServices(['http://localhost:8000/docs', 'http://localhost:8000/openapi.json']))
      .toEqual([{ url: 'http://localhost:8000/docs', label: 'localhost:8000/docs' }])
    expect(localServices(['http://localhost:8000/a', 'http://localhost:8000/b'])[0]?.label).toBe('localhost:8000/b')
  })

  it('较新的服务在前，只有接口的端口排在后面但仍可打开', () => {
    expect(localServices(['http://localhost:3000/', 'http://localhost:5173/', 'http://127.0.0.1:7783/api']).map(({ label }) => label))
      .toEqual(['localhost:5173', 'localhost:3000', '127.0.0.1:7783/api'])
    // 旧服务又出现接口地址，说明它仍在使用
    expect(localServices(['http://localhost:3000/', 'http://localhost:5173/', 'http://localhost:3000/api']).map(({ label }) => label))
      .toEqual(['localhost:3000', 'localhost:5173'])
    // /apidocs 是页面，不按接口处理
    expect(localServices(['http://localhost:1/apidocs', 'http://localhost:2/v1/x']).map(({ label }) => label))
      .toEqual(['localhost:1/apidocs', 'localhost:2/v1/x'])
  })

  it('通配地址换成 localhost，忽略无效地址', () => {
    expect(localServices(['http://0.0.0.0:5173/app?x=1', 'http://[::]:4000/', 'http://localhost:99999/', 'x'])).toEqual([
      { url: 'http://localhost:4000/', label: 'localhost:4000' },
      { url: 'http://localhost:5173/app?x=1', label: 'localhost:5173/app' },
    ])
    expect(localServices(['http://[::1]:3000/'])[0]?.url).toBe('http://[::1]:3000/')
  })
})

describe('conversationServiceUrls', () => {
  it('读取运行中命令的地址，去掉颜色和结尾标点', () => {
    const vite = '  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\n'
    expect(conversationServiceUrls([command(vite, { status: 'inProgress', exitCode: null })])).toEqual(['http://localhost:5173/'])
    expect(conversationServiceUrls([command('see (http://127.0.0.1:80/a).', { status: 'inProgress' })])).toEqual(['http://127.0.0.1:80/a'])
    expect(conversationServiceUrls([command('http://localhost:80/a_(b)', { status: 'inProgress' })])).toEqual(['http://localhost:80/a_(b)'])
    expect(conversationServiceUrls([command('http://example.com:80/ http://localhost/', { status: 'inProgress' })])).toEqual([])
  })

  it('已结束的命令只认启动日志，失败、中断和搜索结果不算', () => {
    const log = 'Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)'
    expect(conversationServiceUrls([command(log, { command: 'cat /tmp/dev.log' })])).toEqual(['http://127.0.0.1:8000'])
    expect(conversationServiceUrls([command(log, { exitCode: undefined })])).toEqual(['http://127.0.0.1:8000'])
    // localhost 本身不能当成 "local" 提示词
    expect(conversationServiceUrls([command('base = "http://localhost:8000/"')])).toEqual([])
    expect(conversationServiceUrls([command(log, { exitCode: 124 })])).toEqual([])
    expect(conversationServiceUrls([command(log, { status: 'interrupted' })])).toEqual([])
    for (const search of ['rg running docs', 'cd a && git -C b diff', 'bash -lc "grep -n running a"']) {
      expect(conversationServiceUrls([command(log, { command: search })])).toEqual([])
    }
  })

  it('读取后台命令的输出工具，正文和其他工具不算', () => {
    const text = 'Local: http://localhost:5173/'
    const tool = (name: string): ItemView =>
      ({ kind: 'other', id: name, type: 'dynamicToolCall', summary: '', status: 'completed', toolDetails: { name, result: text } })
    expect(conversationServiceUrls([tool('BashOutput')])).toEqual(['http://localhost:5173/'])
    expect(conversationServiceUrls([tool('WebFetch'), { kind: 'agent', id: 'a', text, streaming: false } as ItemView])).toEqual([])
  })

  it('长输出只看首尾', () => {
    const filler = 'x\n'.repeat(20_000)
    const output = `Local: http://localhost:1/\n${filler}Local: http://localhost:2/\n${filler}Local: http://localhost:3/`
    expect(conversationServiceUrls([command(output, { status: 'inProgress' })])).toEqual(['http://localhost:1/', 'http://localhost:3/'])
  })
})
