import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudeHookServer } from './claudeHookServer'
import type { ClaudeHookEvent } from './claudeHookStatus'
import { planSessionStartHook } from './claudeSessionStartHook'

const dirs: string[] = []
const servers: ClaudeHookServer[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('SessionStart Hook 规划', () => {
  it('普通 node 直接运行转发脚本（exec 形式，不经 Shell）', () => {
    const plan = planSessionStartHook('/tmp/h', 4000, { platform: 'linux', execPath: '/usr/bin/node', electronAsNode: false, env: {} })
    expect(plan?.hook).toEqual({ type: 'command', command: '/usr/bin/node', args: ['/tmp/h/session-start-4000.cjs'], timeout: 5 })
    expect(plan?.launcher).toBeUndefined()
    expect(plan?.script.content).toContain("port: 4000, path: '/claude/SessionStart'")
    // 脚本不向 stdout 输出任何内容：SessionStart 的输出会进入模型上下文
    expect(plan?.script.content).not.toMatch(/console\.|stdout/)
  })

  it('Windows 上的 Electron 经 cmd 包装设 ELECTRON_RUN_AS_NODE', () => {
    const plan = planSessionStartHook('C:\\Users\\A B\\hooks', 4000, {
      platform: 'win32', execPath: 'C:\\Program Files\\QingCode\\QingCode.exe', electronAsNode: true, env: { SystemRoot: 'C:\\WINDOWS' },
    })
    expect(plan?.hook).toEqual({ type: 'command', command: 'C:\\WINDOWS\\System32\\cmd.exe', args: ['/d', '/c', 'C:\\Users\\A B\\hooks\\session-start-4000.cmd'], timeout: 5 })
    expect(plan?.launcher?.content).toBe('@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"C:\\Program Files\\QingCode\\QingCode.exe" "C:\\Users\\A B\\hooks\\session-start-4000.cjs"\r\n')
    // 路径含 cmd 特殊字符时不登记
    expect(planSessionStartHook('C:\\Users\\a&b', 1, { platform: 'win32', execPath: 'x.exe', electronAsNode: true, env: {} })).toBeNull()
  })

  it('POSIX 上的 Electron 经 sh 包装', () => {
    const plan = planSessionStartHook('/tmp/h', 1, { platform: 'linux', execPath: "/opt/Qing Code/qn", electronAsNode: true, env: {} })
    expect(plan?.hook).toEqual({ type: 'command', command: '/bin/sh', args: ['/tmp/h/session-start-1.sh'], timeout: 5 })
    expect(plan?.launcher?.content).toBe("#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/opt/Qing Code/qn' '/tmp/h/session-start-1.cjs'\n")
  })
})

function runHook(hook: { command: string; args: string[] }, env: NodeJS.ProcessEnv, input: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(hook.command, hook.args, { env, stdio: ['pipe', 'pipe', 'ignore'] })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout }))
    child.stdin.end(input)
  })
}

describe('SessionStart 转发（端到端）', () => {
  it('登记进设置文件，转发脚本把负载送到回环服务，不输出任何内容', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-ss-test-'))
    dirs.push(dir)
    const server = new ClaudeHookServer({ dir, env: {}, runtime: { platform: process.platform, execPath: process.execPath, electronAsNode: false, env: process.env } })
    servers.push(server)
    const events: ClaudeHookEvent[] = []
    const lease = await server.lease((event) => events.push(event), { version: '2.1.337' })
    const settings = JSON.parse(fs.readFileSync(lease!.args[1]!, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[] }> }>> }
    const hook = settings.hooks.SessionStart![0]!.hooks[0]!

    const result = await runHook(hook, { ...process.env, ...lease!.env }, JSON.stringify({ session_id: 'new-id', source: 'clear', hook_event_name: 'SessionStart' }))
    expect(result).toEqual({ code: 0, stdout: '' })
    expect(events).toEqual([{ name: 'SessionStart', source: 'clear', sessionId: 'new-id' }])

    // 旧版本不登记 SessionStart，设置文件分开
    const old = await server.lease(() => undefined, { version: '2.1.100' })
    expect(old!.args[1]).not.toBe(lease!.args[1])
    expect(JSON.parse(fs.readFileSync(old!.args[1]!, 'utf8')).hooks.SessionStart).toBeUndefined()

    // 没有令牌时静默退出
    const { [Object.keys(lease!.env)[0]!]: _token, ...rest } = { ...process.env, ...lease!.env }
    expect(await runHook(hook, rest, '{}')).toEqual({ code: 0, stdout: '' })
    expect(events).toHaveLength(1)
  })
})
