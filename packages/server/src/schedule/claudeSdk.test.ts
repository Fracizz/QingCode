import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LIMIT_CONTINUATION_PROMPT, type ScheduleSummary } from '@qn/protocol'
import { ClaudeBridge, type ClaudeDeps } from '../claude/bridge'
import { ScheduleRunner } from './runner'
import { ScheduleService } from './service'

const start = Date.parse('2026-11-27T08:59:00Z')
const threadId = 'fixture-thread'
const limited = { agent: 'claude', threadId, turnId: 'rejected', resetsAt: start + 30_000 }
let cwd: string
let bridge: ClaudeBridge
let runner: ScheduleRunner
let service: ScheduleService
const prompts: unknown[] = []

function once() {
  return service.request('schedule.upsert', {
    agent: 'claude', cwd, name: '一次', threadId, prompt: '请检查', chatSend: true, enabled: true,
    cadence: { frequency: 'once', date: '2026-11-27', time: '09:00', timeZone: 'UTC' },
  }) as ScheduleSummary
}

function enable() {
  service.recordLimit('claude', threadId, limited.turnId, limited.resetsAt, {})
  service.request('schedule.continuation.enable', { ...limited, cwd })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(start)
  prompts.length = 0
  cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qn-scheduled-sdk-')))
  const deps: ClaudeDeps = {
    listSessions: async () => [{ sessionId: threadId, lastModified: start, cwd, summary: 'fixture' }],
    getSessionMessages: async () => [],
    query: ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === 'string') prompts.push(prompt)
        else for await (const message of prompt) {
          prompts.push(message.message.content)
          break
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' }
      },
      interrupt: async () => {}, close: () => {},
    }),
  }
  bridge = new ClaudeBridge({
    send: (_, frame) => { if (frame.t === 'codex.recv') runner.receiveResponse('claude', frame.msg) },
    broadcastRecv: (_, msg) => runner.receive('claude', msg), broadcastEvt: vi.fn(), log: vi.fn(),
  }, { stateDir: cwd, deps, resolve: () => ({ path: 'fake-claude', version: '2.1.358' }) })
  runner = new ScheduleRunner({ claude: bridge, codex: bridge, pi: bridge })
  service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
})

afterEach(() => {
  service.stop()
  runner.stop()
  bridge.shutdown()
  vi.useRealTimers()
  fs.rmSync(cwd, { recursive: true, force: true })
})

it.each(['once', 'continue'])('重启后通过 ClaudeBridge 将已确认的 %s 交给 SDK 一次', async (method) => {
  if (method === 'once') once()
  else enable()
  service.stop()
  service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
  await vi.advanceTimersByTimeAsync(60_000)
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  expect(JSON.stringify(prompts)).toContain(method === 'once' ? '请检查' : LIMIT_CONTINUATION_PROMPT)
  if (method === 'once') expect(service.request('schedule.list', { cwd })).toMatchObject([
    { enabled: false, lastRun: { status: 'succeeded' } },
  ])
  else expect(service.request('schedule.continuation.get', limited)).toMatchObject({ status: 'sent' })
})

it.each(['once', 'continue'])('另一客户端的只读访问不影响已确认的 %s', async (method) => {
  await bridge.open({})
  if (method === 'once') once()
  else enable()
  await bridge.open({ metadataOnly: true, keepSdkMode: true })
  await vi.advanceTimersByTimeAsync(60_000)
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
})

it('已切到终端模式后，另一客户端的只读访问不会重新放行 SDK', async () => {
  await bridge.open({})
  await bridge.open({ metadataOnly: true })
  await bridge.open({ metadataOnly: true, keepSdkMode: true })
  await expect(bridge.open({ requireSameConfiguration: true, scheduledClaudeSdk: true }))
    .rejects.toMatchObject({ code: 'chat_unavailable' })
})

it('终端模式、旧任务和不同的运行配置都不能在后台打开 SDK', async () => {
  const scheduled = { requireSameConfiguration: true, scheduledClaudeSdk: true } as const
  await bridge.open({})
  await expect(bridge.open({ requireSameConfiguration: true })).rejects.toMatchObject({ code: 'chat_unavailable' })
  await expect(bridge.open({ ...scheduled, claudeConfigDir: cwd })).rejects.toMatchObject({ code: 'config_dir_busy' })
  await expect(bridge.open({ ...scheduled, claudePath: path.join(cwd, 'other') })).rejects.toMatchObject({ code: 'config_dir_busy' })
  await bridge.open({ metadataOnly: true })
  await expect(bridge.open(scheduled)).rejects.toMatchObject({ code: 'chat_unavailable' })
  expect(prompts).toHaveLength(0)
})

it('切回终端后，重启和重新启用都不能沿用单次发送的 SDK 授权', async () => {
  const { id } = once()
  enable()
  service.disableClaudeSdk()
  service.stop()
  service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
  expect(() => service.request('schedule.setEnabled', { cwd, id, enabled: true })).toThrow('重新保存')
  expect(service.request('schedule.continuation.get', limited)).toMatchObject({ status: 'cancelled' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(prompts).toHaveLength(0)
})
