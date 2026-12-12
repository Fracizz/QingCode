import { appendFile, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseChatRead } from '../terminal/terminalChat'
import { readTerminalTranscript } from './terminalTranscript'

const sessionId = '49cd9471-aa5f-49b4-b77a-e73af542ac96'
const stamp = '2026-12-12T02:12:15Z'
const line = (value: unknown) => JSON.stringify(value) + '\n'
const spawn = (id: string, name = 'Agent') => ({ type: 'assistant', sessionId, message: {
  content: [{ type: 'tool_use', name, id, input: { description: '阅读代码', subagent_type: 'Explore' } }],
} })
const result = (id: string, agentId: string) => ({
  type: 'user', sessionId, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'dispatched' }] },
  toolUseResult: { status: 'async_launched', agentId, prompt: 'private' },
})
const reply = (text: string) => ({
  type: 'assistant', sessionId, isSidechain: true, message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
})

describe('Claude 原终端子任务记录', () => {
  let config: string
  let directory: string
  let file: string
  const resolved = vi.fn()
  const child = (id: string) => path.join(directory, `agent-${id}.jsonl`)
  const meta = (id: string) => path.join(directory, `agent-${id}.meta.json`)
  const read = (params?: { before?: string; after?: string; subagentCursor?: string }) =>
    readTerminalTranscript(sessionId, config, params, resolved)
  const task = async (id: string, info: Record<string, unknown>, rows: unknown[]) => {
    await writeFile(meta(id), line({ agentType: 'Explore', description: '同名任务', ...info }))
    await writeFile(child(id), rows.map(line).join(''))
  }

  beforeEach(async () => {
    resolved.mockClear()
    config = await mkdtemp(path.join(tmpdir(), 'qn-subagents-'))
    const project = path.join(config, 'projects', 'sample')
    directory = path.join(project, sessionId, 'subagents')
    file = path.join(project, sessionId + '.jsonl')
    await mkdir(directory, { recursive: true })
    await writeFile(file, line(spawn('root')) + line(result('root', 'a')) + line({ ...reply('主会话结束'), isSidechain: false }))
  })

  afterEach(async () => { await rm(config, { recursive: true, force: true }) })

  it('主会话结束后，子任务按独立游标推进，半行、重连、替换和删除都不会混入主记录', async () => {
    await task('a', { toolUseId: 'root' }, [
      { type: 'user', message: { content: 'private' }, agentId: 'a', timestamp: stamp },
      { type: 'assistant', agentId: 'a', message: { content: [
        { type: 'thinking', thinking: 'private' },
        { type: 'tool_use', name: 'Read', id: 'read', input: { file_path: 'index.ts', content: 'private' } },
      ] } },
    ])
    const first = await read()
    expect(resolved).toHaveBeenCalledWith(file, directory)
    expect(first.subagents).toMatchObject([{
      id: 'a', toolId: 'root', name: 'Explore', status: 'working', startedAt: Date.parse(stamp),
      activity: [{ id: 'read', tool: 'Read', status: 'working', summary: 'index.ts' }],
    }])
    expect(JSON.stringify(first.subagents)).not.toContain('private')
    expect(first.subagentCursor).toMatch(/^[\w-]{43}$/)
    const { after, subagentCursor } = first
    await appendFile(child('a'), line({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'read', content: 'private' },
    ] } }) + JSON.stringify(reply('子任务完成')))
    const second = await read({ after, subagentCursor })
    expect(second.entries).toEqual([])
    expect(second.after).toBe(after)
    expect(second.subagents).toMatchObject([{ status: 'working', activity: [{ status: 'completed' }] }])
    expect(second.subagentCursor).not.toBe(subagentCursor)
    const unchanged = await read({ after, subagentCursor: second.subagentCursor })
    expect(unchanged.subagents).toBeUndefined()
    expect(unchanged.subagentCursor).toBe(second.subagentCursor)
    await appendFile(child('a'), '\n')
    const complete = await read({ after, subagentCursor: second.subagentCursor })
    expect(complete.subagents).toMatchObject([{ status: 'completed', result: '子任务完成' }])
    expect((await read()).subagents).toEqual(complete.subagents)
    await rename(child('a'), child('other'))
    await writeFile(child('a'), line(reply('已替换')))
    expect((await read({ after })).subagents).toMatchObject([{ status: 'completed', result: '已替换', activity: [] }])
    await rm(child('a'))
    expect((await read({ after, subagentCursor: complete.subagentCursor })).subagents).toEqual([])
  })

  it('实际 CLI 的 SubagentHandback 以配对成功回执为准，不提前展示报告或误作用户新消息', async () => {
    const handback = { type: 'assistant', agentId: 'a', sessionId, message: { stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'send', name: 'SubagentHandback', input: { message: '<system-reminder>private</system-reminder>SUB-817' } },
    ] } }
    const ack = (tool: string, success: boolean) => ({ type: 'user', agentId: 'a', sessionId, message: { content: [
      { type: 'tool_result', tool_use_id: tool, content: 'private' },
    ] }, toolUseResult: { success } })
    await task('a', { toolUseId: 'root' }, [handback, ack('other', true)])
    const first = await read()
    expect(first.subagents?.[0]?.status).toBe('working')
    expect(JSON.stringify(first.subagents)).not.toContain('SUB-817')
    await appendFile(child('a'), line(ack('send', true)))
    await appendFile(file, line({ type: 'user', sessionId, origin: { kind: 'peer', handback: true },
      message: { content: '内部回传内容' } }))
    const done = await read({ after: first.after, subagentCursor: first.subagentCursor })
    expect(done.entries).toEqual([])
    expect(done.subagents).toMatchObject([{ status: 'completed', result: 'SUB-817', activity: [{ status: 'completed' }] }])
    expect((await read()).subagents).toEqual(done.subagents)
    await task('a', { toolUseId: 'root' }, [handback, ack('send', false)])
    const failed = await read()
    expect(failed.subagents?.[0]?.status).toBe('failed')
    expect(failed.subagents?.[0]?.result).toBeUndefined()
  })

  it('只归到唯一发起者，过滤 fork 复制的自身发起记录，等待迟到的父节点', async () => {
    await task('b', { toolUseId: 'nested' }, [reply('nested')])
    expect((await read()).subagents).toEqual([])
    await task('a', { toolUseId: 'root' }, [spawn('root'), spawn('nested', 'Task')])
    const tree = await read()
    expect(tree.subagents).toMatchObject([{ id: 'a' }, { id: 'b', parentId: 'a', result: 'nested' }])
    await appendFile(file, line(spawn('nested')))
    expect((await read()).subagents?.map((a) => a.id)).toEqual(['a'])
  })

  it('显式父级、无元数据的结构化回执、循环引用和不完整的元数据分别处理', async () => {
    await writeFile(child('a'), line(reply('没有元数据')))
    await task('b', { parentAgentId: 'a' }, [reply('嵌套')])
    await task('c', { parentAgentId: 'd' }, [])
    await task('d', { parentAgentId: 'c' }, [])
    await task('x', { parentAgentId: 'x' }, [])
    await task('z', { spawnDepth: 1 }, [])
    await task('fake', { toolUseId: 'root' }, [])
    await writeFile(meta('fake'), '{"agentType":')
    expect((await read()).subagents).toMatchObject([
      { id: 'a', toolId: 'root', name: 'Explore', description: '阅读代码' },
      { id: 'b', parentId: 'a' },
      { id: 'z', status: 'unknown' },
    ])
  })

  it('拒绝不同会话、其他子代理的行及不可展示的控制消息，限制活动与结果大小', async () => {
    await task('a', { toolUseId: 'root' }, [
      ...Array.from({ length: 40 }, (_, i) => spawn('t' + i, 'Read')),
      reply('<system-reminder>private</system-reminder>' + '好'.repeat(3000)),
      { ...reply('private'), agentId: 'b' }, { ...reply('private'), sessionId: 'other' },
    ])
    const [agent] = (await read()).subagents!
    expect(agent?.activity).toHaveLength(12)
    expect(agent?.result).toHaveLength(2048)
    expect(agent?.result).not.toContain('private')
    await appendFile(child('a'), line({ type: 'user', message: { content: '[Request interrupted by user]' } }))
    expect((await read()).subagents?.[0]?.status).toBe('failed')
  })

  it('拒绝硬链接、符号链接及整个子目录的重定向，原聊天照常读取', async () => {
    if (process.platform === 'win32') return
    const outside = path.join(config, 'outside')
    await writeFile(outside, line(reply('不可见')))
    await link(outside, child('a'))
    expect((await read()).subagents).toEqual([])
    await rm(child('a'))
    await symlink(outside, child('a'))
    expect((await read()).subagents).toEqual([])
    await rm(child('a'))
    await task('a', { toolUseId: 'root' }, [reply('不可见')])
    const moved = path.join(config, 'moved')
    await rename(directory, moved)
    await symlink(moved, directory, 'dir')
    const page = await read()
    expect(page.entries.length).toBeGreaterThan(0)
    expect(page.subagents).toEqual([])
    expect(resolved).toHaveBeenLastCalledWith(file, undefined)
  })

  it('请求只允许固定长度版本号，历史读取和未开启监听的普通读取不扫描子任务', async () => {
    const params = { termId: 'term-1', sessionId, subagentCursor: 'x'.repeat(43) }
    expect(parseChatRead(params)).toMatchObject(params)
    expect(() => parseChatRead({ ...params, subagentCursor: '/etc/passwd' })).toThrow()
    expect((await read({ before: 'bad' })).subagentCursor).toBeUndefined()
    expect((await readTerminalTranscript(sessionId, config)).subagents).toBeUndefined()
    expect(resolved).not.toHaveBeenCalled()
  })
})
