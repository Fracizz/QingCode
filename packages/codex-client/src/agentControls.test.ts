import { describe, expect, it, vi } from 'vitest'
import {
  backgroundTaskDetails, backgroundTaskProgressLabel, backgroundTaskRows, backgroundTaskTypeLabel, listBackgroundTasks, listMcpStatus, listSlashCommands, mergeSlashCommands, parseBackgroundTasks,
  rewindFiles, stopBackgroundTask, supportsMcpStatus,
} from './agentControls'
import type { CodexRpcLike } from './api'
import {
  applyBackgroundTaskList, applyNotification, emptyState, failActiveThreads, loadThread, type ConversationState, type ItemView,
} from './conversation'
import type { ServerNotification } from './codex-types'
import { sessionDisplayStatus, sessionStatus } from './threadStatus'

const task = { id: 'build', type: 'local_bash', description: '构建' }
const notify = (state: ConversationState, method: string, params: unknown) =>
  applyNotification(state, { method, params } as unknown as ServerNotification)
const updated = (state: ConversationState, tasks: unknown[]) =>
  notify(state, 'qingcode/backgroundTasks/updated', { threadId: 't', tasks })
const rpcWith = (result: unknown) => {
  const request = vi.fn(async (_method: string, _params: unknown) => result)
  return { request, rpc: { request } as unknown as CodexRpcLike }
}

it('MCP 状态由目标能力控制，区分会话未启动和确实没有服务', async () => {
  expect(supportsMcpStatus({ capabilities: { mcpStatus: true } })).toBe(true)
  expect(supportsMcpStatus({ capabilities: { commandList: true } })).toBe(false)
  expect(await listMcpStatus(rpcWith({ available: false }).rpc, 'claude', 't')).toBeNull()
  expect(await listMcpStatus(rpcWith({ available: true, servers: [] }).rpc, 'claude', 't')).toEqual([])
  const request = rpcWith({ data: [{ name: 'catalog', runtimeStatus: null, authStatus: 'notLoggedIn',
    tools: { mcp__catalog__read: { name: 'read', description: 'private metadata' } },
    environmentId: 'local', pluginId: 'search@catalog' }], nextCursor: null })
  expect(await listMcpStatus(request.rpc, 'codex', 't')).toEqual([
    { name: 'catalog', status: 'authenticationRequired', toolCount: 1, toolNames: ['read'], environmentId: 'local', pluginId: 'search@catalog' },
  ])
  expect(request.request).toHaveBeenCalledWith('mcpServerStatus/list', { threadId: 't', detail: 'toolsAndAuthOnly', cursor: null })
})

it('MCP 状态保留旧版 Claude 的工具数，并用固定状态表示 Codex 工具发现错误', async () => {
  const claude = rpcWith({ available: true, servers: [
    { name: 'old', status: 'connected', toolCount: 2 },
    { name: 'new', status: 'connected', toolNames: ['write', 'read', false, 'write'] },
  ] })
  expect(await listMcpStatus(claude.rpc, 'claude', 't')).toEqual([
    { name: 'old', status: 'connected', toolCount: 2 },
    { name: 'new', status: 'connected', toolCount: 2, toolNames: ['read', 'write'] },
  ])
  const codex = rpcWith({ data: [
    { name: 'offline', runtimeStatus: 'failed', tools: {}, toolsError: 'private details' },
    { name: 'empty', runtimeStatus: 'connected', tools: {}, toolsError: null },
  ] })
  expect(await listMcpStatus(codex.rpc, 'codex', 't')).toEqual([
    { name: 'offline', status: 'failed', toolsUnavailable: true },
    { name: 'empty', status: 'connected', toolCount: 0, toolNames: [] },
  ])
})

describe('后台任务', () => {
  it('详情只显示明确关联的条目或同一次任务运行的输出', () => {
    const active = { active: true, connected: true, stopping: false }
    const command: ItemView = { kind: 'command', id: 'c1', command: '构建', output: '当前进程', status: 'inProgress' }
    const other = { ...command, id: 'c2', output: '同名命令' }
    expect(backgroundTaskDetails({ ...task, itemId: 'c1' }, [command, other], 'codex', active).output).toBe('当前进程')
    expect(backgroundTaskDetails({ ...task, itemId: 'c1' }, [other], 'codex', active).output).toBeUndefined()
    expect(backgroundTaskDetails(task, [command], 'codex', active).output).toBeUndefined()
    const record: ItemView = { kind: 'backgroundTask', id: 'n', taskId: 'build', runId: 'old',
      status: 'completed', summary: '完成', result: '原始结果' }
    expect(backgroundTaskDetails({ ...task, runId: 'new' }, [record], 'claude', active)).toMatchObject({
      label: '运行中', output: undefined, finished: false,
    })
    expect(backgroundTaskDetails({ ...task, runId: 'old' }, [record], 'claude', { ...active, active: false })).toMatchObject({
      label: '已完成', output: '原始结果', finished: true,
    })
    expect(backgroundTaskDetails(task, [record], 'claude', { ...active, active: false }).label).toBe('已结束')
  })

  it('后台任务先展示父任务，再展示子任务，并保留缺少父项的旧数据', () => {
    const child = { id: 'test', parentTaskId: task.id, type: 'local_bash', description: '测试',
      progress: { summary: '正在验证', lastTool: 'Bash', toolCalls: 2 } }
    const orphan = { id: 'orphan', parentTaskId: 'removed', type: 'local_bash', description: '上报' }
    const tasks = parseBackgroundTasks([child, orphan, task])
    expect(backgroundTaskRows(tasks)).toEqual([
      { task: orphan, depth: 0 }, { task, depth: 0 }, { task: child, depth: 1 },
    ])
    expect(backgroundTaskProgressLabel(tasks[0]!)).toBe('正在验证')
  })

  it('解析时丢弃缺少 ID 的条目', () => {
    expect(parseBackgroundTasks([task, { type: 'x' }, null])).toEqual([task])
    expect(parseBackgroundTasks([{ ...task, startedAt: 1000 }, { ...task, startedAt: 'x' }])).toEqual([{ ...task, startedAt: 1000 }, task])
    expect(parseBackgroundTasks(undefined)).toEqual([])
    expect(backgroundTaskTypeLabel('local_bash')).toBe('命令')
    expect(backgroundTaskTypeLabel('other_kind')).toBe('other_kind')
    expect(backgroundTaskTypeLabel('')).toBe('任务')
  })

  it('通知全量替换，没打开过的会话收到空列表不建视图', () => {
    const empty = emptyState()
    expect(updated(empty, [])).toBe(empty)
    const running = updated(empty, [task])
    expect(running.threads.t?.backgroundTasks).toEqual([task])
    expect(running.threads.t?.status).toBe('idle')
    expect(updated(running, []).threads.t?.backgroundTasks).toEqual([])
  })

  it('重新载入历史保留任务；进程退出和会话关闭时清除', () => {
    const state = updated(emptyState(), [task])
    expect(loadThread(state, { id: 't', turns: [] }).threads.t?.backgroundTasks).toEqual([task])
    const failed = failActiveThreads(state, '进程退出').threads.t!
    expect(failed.backgroundTasks).toBeUndefined()
    // 只有后台任务的空闲会话不应显示为失败。
    expect(failed.status).toBe('idle')
    expect(notify(state, 'thread/closed', { threadId: 't' }).threads.t?.backgroundTasks).toBeUndefined()
  })

  it('重新接入时同步后台任务，任务结束后恢复原有结果和未读状态', () => {
    const snapshot = (state: ConversationState, threads: unknown[]) =>
      notify(state, 'qingcode/backgroundTasks/snapshot', { threads })
    const finished = notify(emptyState(), 'turn/completed', { threadId: 't', turn: { id: 'turn', status: 'completed', items: [] } })
    const agentTask = { ...task, type: 'local_agent' }
    const running = snapshot(finished, [{ threadId: 't', tasks: [agentTask] }, { threadId: 'other', tasks: [agentTask] }])
    const view = running.threads.t!
    expect(sessionDisplayStatus(view, undefined, true)).toBe('waiting')
    expect(sessionStatus(view)).toBe('completed')
    expect(view.status).toBe('idle')
    expect(view.activeTurnId).toBeNull()
    expect(sessionDisplayStatus({ ...view, activity: 'pending' })).toBe('pending')
    expect(sessionDisplayStatus({ ...view, activity: 'input' })).toBe('input')
    expect(sessionDisplayStatus(running.threads.other)).toBe('waiting')
    expect(sessionDisplayStatus(running.threads.other, 'pending')).toBe('pending')
    expect(sessionDisplayStatus(snapshot(finished, [{ threadId: 't', tasks: [task] }]).threads.t, undefined, true)).toBe('unread')
    expect(sessionDisplayStatus(updated(running, []).threads.t, undefined, true)).toBe('unread')
    expect(sessionDisplayStatus(snapshot(running, []).threads.t)).toBe('completed')
  })

  it('唤醒摘要在两端显示本地时间，重连和刷新结果一致，旧目标没有此字段', async () => {
    const params = { threadId: 't', tasks: [], wakeup: { id: 'wake-1', count: 2, nextAt: Date.now() + 2400_000 } }
    const state = notify(emptyState(), 'qingcode/backgroundTasks/updated', params)
    const label = state.threads.t?.backgroundTasks?.[0]?.description
    expect(label).toMatch(/^等待下次唤醒 · 预计 .+/)
    const snapshot = notify(emptyState(), 'qingcode/backgroundTasks/snapshot', { threads: [params] })
    expect(snapshot.threads.t?.backgroundTasks?.[0]?.description).toBe(label)
    expect(await listBackgroundTasks(rpcWith(params).rpc, 't')).toEqual(state.threads.t?.backgroundTasks)
    expect(updated(state, []).threads.t?.backgroundTasks?.[0]?.description).toBeUndefined()
  })

  it('列表回包比期间收到的通知旧时丢弃', () => {
    const state = loadThread(emptyState(), { id: 't', turns: [] })
    expect(applyBackgroundTaskList(state, 't', [], undefined)).toBe(state)
    expect(applyBackgroundTaskList(state, 't', [task], undefined).threads.t?.backgroundTasks).toEqual([task])
    const notified = updated(state, [])
    expect(applyBackgroundTaskList(notified, 't', [task], undefined)).toBe(notified)
    expect(applyBackgroundTaskList(state, 'missing', [task], undefined)).toBe(state)
  })

  it('列出与停止走 qingcode 方法', async () => {
    const list = rpcWith({ tasks: [task] })
    expect(await listBackgroundTasks(list.rpc, 't')).toEqual([task])
    expect(list.request).toHaveBeenCalledWith('qingcode/backgroundTasks/list', { threadId: 't' })
    const stop = rpcWith({})
    await stopBackgroundTask(stop.rpc, 't', 'build')
    expect(stop.request).toHaveBeenCalledWith('qingcode/backgroundTasks/stop', { threadId: 't', taskId: 'build' })
  })
})

describe('原生斜杠命令', () => {
  it('解析命令名与参数说明', async () => {
    const { rpc } = rpcWith({ commands: [
      { name: '/review', description: '评审', argumentHint: '<文件>' }, { name: '' }, { name: 'plain' },
    ] })
    expect(await listSlashCommands(rpc, 't')).toEqual([
      { name: 'review', description: '评审', argumentHint: '<文件>' }, { name: 'plain', description: '' },
    ])
    expect(await listSlashCommands(rpcWith({}).rpc, 't')).toEqual([])
  })

  it('内置命令优先，已列出的技能与重复项不再出现', () => {
    const names = ['help', 'compact', 'commit', 'skill:deploy', 'skill:unlisted', 'review', 'review', 'plan']
    const commands = names.map((name) => ({ name, description: '' }))
    expect(mergeSlashCommands('claude', commands, ['commit', 'deploy']).map(({ name }) => name))
      .toEqual(['skill:unlisted', 'review'])
    expect(mergeSlashCommands('pi', commands, ['commit', 'deploy']).map(({ name }) => name))
      .toEqual(['skill:unlisted', 'review', 'plan'])
  })
})

describe('文件回滚', () => {
  it('回包补齐缺省字段，保留部分跳过的说明', async () => {
    const partial = rpcWith({ canRewind: true, filesChanged: ['a.ts', 3], insertions: 2, deletions: -1, error: '有 1 个链接类文件未恢复' })
    expect(await rewindFiles(partial.rpc, 't', 'u', true)).toEqual({
      canRewind: true, filesChanged: ['a.ts', '3'].slice(0, 1), insertions: 2, deletions: 0, error: '有 1 个链接类文件未恢复',
    })
    expect(partial.request).toHaveBeenCalledWith('qingcode/files/rewind', { threadId: 't', turnId: 'u', dryRun: true })
    expect(await rewindFiles(rpcWith(null).rpc, 't', 'u', false))
      .toEqual({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0 })
  })
})
