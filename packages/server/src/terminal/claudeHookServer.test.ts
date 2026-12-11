import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeHookServer, withLoopbackNoProxy, type ClaudePermissionRequest } from './claudeHookServer'
import type { ClaudeHookEvent, ClaudeWorkerHookEvent } from './claudeHookStatus'
import type { PiSessionEvent } from './piSessionExtension'

const servers: ClaudeHookServer[] = []
const dirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const server of servers.splice(0)) server.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function makeServer(env: NodeJS.ProcessEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-hook-test-'))
  dirs.push(dir)
  const server = new ClaudeHookServer({ dir, env })
  servers.push(server)
  return server
}

async function post(url: string, token: string | null, body: string): Promise<number> {
  const res = await fetch(url, { method: 'POST', headers: token ? { 'X-QingCode-Hook': token } : {}, body })
  await res.arrayBuffer()
  return res.status
}

describe('ClaudeHookServer', () => {
  it('按令牌把事件交给对应终端，响应为空的 200', async () => {
    const server = makeServer()
    const events: ClaudeHookEvent[] = []
    const lease = await server.lease((event) => events.push(event))
    expect(lease).not.toBeNull()
    const [flag, file] = lease!.args
    expect(flag).toBe('--settings')
    const settings = JSON.parse(fs.readFileSync(file!, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>> }
    const url = settings.hooks.PreToolUse![0]!.hooks[0]!.url
    const token = lease!.env.QINGCODE_HOOK_TOKEN!
    expect(token).toMatch(/^[0-9a-f]{48}$/)

    expect(await post(url, token, JSON.stringify({ tool_name: 'AskUserQuestion', prompt: 'x' }))).toBe(200)
    expect(events).toEqual([{ name: 'PreToolUse', toolName: 'AskUserQuestion' }])

    // 令牌不符或已注销：照常应答，但不派发
    expect(await post(url, 'nope', '{}')).toBe(200)
    lease!.release()
    expect(await post(url, token, '{}')).toBe(200)
    expect(events).toHaveLength(1)
  })

  it('超大请求体照常读完并只解析开头', async () => {
    const server = makeServer()
    const events: ClaudeHookEvent[] = []
    const lease = await server.lease((event) => events.push(event))
    const settings = JSON.parse(fs.readFileSync(lease!.args[1]!, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>> }
    const url = settings.hooks.PostToolUse![0]!.hooks[0]!.url
    const big = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a' }, tool_response: 'x'.repeat(2 * 1024 * 1024) })
    expect(await post(url, lease!.env.QINGCODE_HOOK_TOKEN!, big)).toBe(200)
    expect(events).toEqual([{ name: 'PostToolUse', toolName: 'Read' }])
  })

  it('pi 领取扩展登记：会话上报按令牌分发，Claude 令牌与路径互不串用', async () => {
    const server = makeServer()
    const sessions: PiSessionEvent[] = []
    const claude: ClaudeHookEvent[] = []
    const claudeLease = await server.lease((event) => claude.push(event))
    const lease = await server.leasePi((event) => sessions.push(event))
    const [flag, file] = lease!.args
    expect(flag).toBe('--extension')
    const source = fs.readFileSync(file!, 'utf8')
    const url = /fetch\('([^']+)'/.exec(source)![1]!
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/pi\/session$/)
    const token = lease!.env.QINGCODE_HOOK_TOKEN!

    expect(await post(url, token, JSON.stringify({ session_id: 's2', reason: 'new', extra: 'x' }))).toBe(200)
    expect(sessions).toEqual([{ sessionId: 's2', reason: 'new' }])
    // Claude 令牌不能投递 pi 上报，pi 令牌也不能投递 Claude 事件
    expect(await post(url, claudeLease!.env.QINGCODE_HOOK_TOKEN!, '{"session_id":"x"}')).toBe(200)
    expect(await post(url.replace('/pi/session', '/claude/Stop'), token, '{}')).toBe(200)
    expect(sessions).toHaveLength(1)
    expect(claude).toHaveLength(0)
    lease!.release()
    expect(await post(url, token, '{"session_id":"s3"}')).toBe(200)
    expect(sessions).toHaveLength(1)
  })

  it('关闭后删除设置文件，之后不再登记', async () => {
    const server = makeServer()
    const lease = await server.lease(() => undefined)
    const file = lease!.args[1]!
    expect(fs.existsSync(file)).toBe(true)
    server.close()
    expect(fs.existsSync(file)).toBe(false)
    expect(await server.lease(() => undefined)).toBeNull()
  })
})

describe('withLoopbackNoProxy', () => {
  it('补上回环地址，保留用户原有项', () => {
    expect(withLoopbackNoProxy({ NO_PROXY: 'corp.local,localhost' }, 'linux')).toEqual({
      NO_PROXY: 'corp.local,localhost,127.0.0.1,::1',
      no_proxy: '127.0.0.1,localhost,::1',
    })
    expect(withLoopbackNoProxy({ NO_PROXY: '*' }, 'linux')).toEqual({ no_proxy: '127.0.0.1,localhost,::1' })
  })

  it('Windows 只写已有的那个大小写', () => {
    expect(withLoopbackNoProxy({ no_proxy: 'x' }, 'win32')).toEqual({ no_proxy: 'x,127.0.0.1,localhost,::1' })
    expect(withLoopbackNoProxy({}, 'win32')).toEqual({ NO_PROXY: '127.0.0.1,localhost,::1' })
  })
})

describe('Claude 派发原生 HTTP Hook', () => {
  async function worker() {
    const server = makeServer()
    const events: ClaudeWorkerHookEvent[] = []
    const requests: ClaudePermissionRequest[] = []
    let onRequest: ((request: ClaudePermissionRequest) => void) | undefined
    const lease = (await server.lease((event, request) => {
      events.push(event)
      if (request) {
        requests.push(request)
        onRequest?.(request)
        onRequest = undefined
      }
    }, { worker: true, version: '2.1.341' }))!
    const settings = JSON.parse(fs.readFileSync(lease.args[1]!, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; url: string; timeout: number }> }>>
    }
    const send = async (event: string, payload: unknown, signal?: AbortSignal) => {
      return new Promise<string>((resolve, reject) => {
        const req = http.request(settings.hooks[event]![0]!.hooks[0]!.url, {
          method: 'POST', headers: { 'X-QingCode-Hook': lease.env.QINGCODE_HOOK_TOKEN! }, signal,
        }, (res) => {
          expect(res.statusCode).toBe(200)
          res.setEncoding('utf8')
          let text = ''
          res.on('data', (chunk: string) => { text += chunk })
          res.on('end', () => resolve(text))
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end(JSON.stringify(payload))
      })
    }
    const nextRequest = () => new Promise<ClaudePermissionRequest>((resolve) => { onRequest = resolve })
    return { settings, events, requests, send, nextRequest }
  }

  it('审批通过 HTTP 请求挂起，接受或拒绝后仅应答一次', async () => {
    const { settings, send, requests, events } = await worker()
    expect(settings.hooks.PermissionRequest![0]!.hooks[0]).toMatchObject({ type: 'http', timeout: 600 })
    const bash = send('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'printf hello' } })
    const arrived = await Promise.race([bash.then(() => 'reply'), expect.poll(() => requests.length).toBe(1).then(() => 'waiting')])
    expect(arrived).toBe('waiting')
    expect(events[0]?.approval).toEqual({ kind: 'command', summary: 'Bash printf hello' })
    expect(requests[0]?.reply('accept')).toBe(true)
    expect(JSON.parse(await bash)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    expect(requests[0]?.reply('decline')).toBe(false)

    const write = send('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/tmp/a', content: 'secret-test-value' } })
    await expect.poll(() => requests.length).toBe(2)
    expect(events[1]?.approval).toEqual({ kind: 'patch', summary: 'Write /tmp/a' })
    expect(requests[1]?.reply('decline')).toBe(true)
    expect(JSON.parse(await write)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: '用户拒绝' } },
    })
    expect(await send('PermissionRequest', { tool_name: 'AskUserQuestion' })).toBe('')
    expect(requests).toHaveLength(2)
  })

  it('只给派发读取 Stop 回复，超时或 CLI 断开时释放审批', async () => {
    const { send, requests, events, nextRequest } = await worker()
    expect(await send('Stop', { last_assistant_message: 'x'.repeat(9000), prompt: 'hidden' })).toBe('')
    expect(events[0]).toEqual({ name: 'Stop', result: 'x'.repeat(8000) })
    const server = makeServer()
    const ordinary = (await server.lease((event) => events.push(event)))!
    const settings = JSON.parse(fs.readFileSync(ordinary.args[1]!, 'utf8'))
    expect(await post(settings.hooks.Stop[0].hooks[0].url, ordinary.env.QINGCODE_HOOK_TOKEN!, '{"last_assistant_message":"hidden"}')).toBe(200)
    expect(await post(settings.hooks.PermissionRequest[0].hooks[0].url, ordinary.env.QINGCODE_HOOK_TOKEN!,
      '{"tool_name":"Bash","tool_input":{"command":"hidden"}}')).toBe(200)
    expect(events.slice(1)).toEqual([{ name: 'Stop' }, { name: 'PermissionRequest', toolName: 'Bash' }])

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const received = nextRequest()
    const timeout = send('PermissionRequest', { tool_name: 'Read' })
    const request = await received
    const expired = vi.fn()
    request.onSettled(expired)
    await vi.advanceTimersByTimeAsync(599_999)
    expect(expired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(expired).toHaveBeenCalledOnce()
    expect(await timeout).toBe('')
    expect(requests[0]!.reply('accept')).toBe(false)
    vi.useRealTimers()

    const abort = new AbortController()
    const cancelled = send('PermissionRequest', { tool_name: 'Read' }, abort.signal)
    await expect.poll(() => requests.length).toBe(2)
    const settled = vi.fn()
    requests[1]!.onSettled(settled)
    abort.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await expect.poll(() => settled.mock.calls.length).toBe(1)
    expect(requests[1]!.reply('accept')).toBe(false)
  })
})
