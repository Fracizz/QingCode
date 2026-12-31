import { appendFile, link, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTerminalTaskEnds, readTerminalTranscript } from './terminalTranscript'
import { promptDigest } from './terminalPromptDigest'
import { ClaudeTerminalChat } from '../terminal/terminalChat'

const SESSION = '136d557b-9838-4ac4-87ae-3487e8c118db'
const OTHER = '4cb4fa44-ea77-46aa-ac88-b38ee338aac6'
const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('')
const user = (uuid: string, content: unknown) => ({ uuid, type: 'user', sessionId: SESSION, message: { content } })
const assistant = (uuid: string, content: unknown) =>
  ({ uuid, type: 'assistant', sessionId: SESSION, message: { id: 'msg-a', content } })

describe('Claude 终端历史', () => {
  let config: string
  let project: string
  let file: string

  it('回顾保留位置，只去掉 CLI 尾注，忽略无正文和旁支', async () => {
    const row = { type: 'system', subtype: 'away_summary', isMeta: true, sessionId: SESSION, uuid: 'recap',
      content: 'Recap: 检查 /config 完成。 (turn off recaps in /config)' }
    await writeFile(file, jsonl(user('ask', '问题'), row, { ...row, isSidechain: true }, { ...row, content: null }))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries.map((entry) => entry.kind)).toEqual(['user', 'recap'])
    expect(page.entries[1]).toEqual({ kind: 'recap', id: 'recap', text: '检查 /config 完成。' })
  })

  beforeEach(async () => {
    config = await mkdtemp(path.join(tmpdir(), 'qn-terminal-transcript-'))
    project = path.join(config, 'projects', '-workspace')
    await mkdir(project, { recursive: true })
    file = path.join(project, `${SESSION}.jsonl`)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(config, { recursive: true, force: true })
  })

  it('仅提取与问题逐一匹配的结构化回答，不把选项、注释和无关字段带入聊天', async () => {
    const row = (id: string, answers: Record<string, string>) => ({
      ...user(id, [{ type: 'tool_result', tool_use_id: id, content: '已回答' }]),
      toolUseResult: { questions: [{ question: '颜色？' }, { question: '数量？' }], answers, annotations: { text: 'private' } },
    })
    await writeFile(file, jsonl(row('one', { '数量？': '二', '颜色？': '绿色', unrelated: 'private' }),
      row('two', { '颜色？': '绿色' }), row('three', { '颜色？': 'x'.repeat(17_000), '数量？': '二' })))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries[0]).toMatchObject({ answers: [{ question: '颜色？', answer: '绿色' }, { question: '数量？', answer: '二' }] })
    expect(page.entries[1]).not.toHaveProperty('answers')
    expect(page.entries[2]).not.toHaveProperty('answers')
    expect(JSON.stringify(page.entries)).not.toContain('private')
  })

  it('API 失败的合成回复作为错误条目，TodoWrite 带出任务清单', async () => {
    await writeFile(file, jsonl(
      assistant('todo', [{ type: 'tool_use', id: 'todo-1', name: 'TodoWrite', input: { todos: [
        { content: '读代码', status: 'completed' }, { content: '改实现', status: 'in_progress' }, { content: '', status: 'pending' },
      ] } }]),
      { uuid: 'err', type: 'assistant', sessionId: SESSION, message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } },
      { uuid: 'other', type: 'assistant', sessionId: SESSION, message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
    ))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries).toEqual([
      expect.objectContaining({ kind: 'tool', name: 'TodoWrite', todos: [{ step: '读代码', status: 'completed' }, { step: '改实现', status: 'inProgress' }] }),
      { id: 'err', kind: 'apiError', text: 'API Error: 529 overloaded' },
    ])
  })

  it('计划审批带出完整计划，供聊天在批准前展示', async () => {
    await writeFile(file, jsonl(assistant('plan', [{ type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode',
      input: { plan: '# 计划\n新建 hello.txt\n', planFilePath: 'C:\\plans\\a.md' } }])))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries).toEqual([expect.objectContaining({ kind: 'tool', name: 'ExitPlanMode', plan: '# 计划\n新建 hello.txt' })])
    await writeFile(file, jsonl(assistant('batch', [
      { type: 'tool_use', id: 'w', name: 'Write', input: { file_path: 'C:\\Users\\a\\.claude\\plans\\a.md', content: '# 计划' } },
      { type: 'tool_use', id: 'o', name: 'Write', input: { file_path: 'C:\\repo\\README.md', content: '# 说明' } },
      { type: 'tool_use', id: 'e', name: 'ExitPlanMode', input: {} },
    ])))
    const tools = (await readTerminalTranscript(SESSION, config)).entries.filter((entry) => entry.kind === 'tool')
    expect(tools.map((tool) => tool.plan)).toEqual(['# 计划', undefined, undefined])
  })

  it('仅增量页提供当前主会话的唯一入队摘要，不生成重复用户气泡', async () => {
    const row = { type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, content: '再检查一次' }
    await writeFile(file, jsonl(row))
    const start = await readTerminalTranscript(SESSION, config)
    expect(start.enqueueDigest).toBeUndefined()
    await appendFile(file, jsonl({ ...row, operation: 'dequeue' }, { ...row, sessionId: OTHER },
      { ...row, agentId: 'task' }, { ...row, isSidechain: true }, { ...row, isMeta: true }, row))
    const next = await readTerminalTranscript(SESSION, config, { after: start.after })
    expect(next).toEqual({ entries: [], after: expect.any(String), enqueueDigest: promptDigest(row.content) })
    await appendFile(file, jsonl(row, row))
    expect((await readTerminalTranscript(SESSION, config, { after: next.after })).enqueueDigest).toBeNull()
  })

  it('带图入队正文报告开头的图片占位数和其后的正文摘要', async () => {
    const row = { type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, content: '[Image #7]  [Image #8]看这两张图' }
    await writeFile(file, jsonl({ ...row, content: '起点' }))
    const start = await readTerminalTranscript(SESSION, config)
    await appendFile(file, jsonl(row))
    const next = await readTerminalTranscript(SESSION, config, { after: start.after })
    expect(next).toMatchObject({ enqueueDigest: promptDigest(row.content), enqueueImages: 2, enqueueTextDigest: promptDigest('看这两张图') })
    await appendFile(file, jsonl({ ...row, content: '[Image #9]' }))
    const imageOnly = await readTerminalTranscript(SESSION, config, { after: next.after })
    expect(imageOnly).toMatchObject({ enqueueImages: 1, enqueueTextDigest: null })
    // 正文中间的占位不按带图引导计数。
    await appendFile(file, jsonl({ ...row, content: '参考[Image #10]' }))
    const inline = await readTerminalTranscript(SESSION, config, { after: imageOnly.after })
    expect(inline.enqueueDigest).toBe(promptDigest('参考[Image #10]'))
    expect(inline).not.toHaveProperty('enqueueImages')
  })

  it('同文的手动输入和 CLI 队列消息保留各自的来源供聊天核对', async () => {
    await writeFile(file, jsonl(
      { ...user('typed', '再检查一次'), promptSource: 'typed' },
      { ...user('queued', '再检查一次'), promptSource: 'queued' },
    ))
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([
      { id: 'typed', kind: 'user', text: '再检查一次', promptSource: 'typed' },
      { id: 'queued', kind: 'user', text: '再检查一次', promptSource: 'queued' },
    ])
  })

  it('从主会话的 CLI 附件还原本轮已读取的引导，过滤后台消息和模型提示', async () => {
    const timestamp = '2026-12-14T09:44:17.765Z'
    const attachment = { type: 'queued_command', commandMode: 'prompt', humanTurn: true, origin: { kind: 'human' },
      prompt: '优化平台侧', source_uuid: 'steer', timestamp }
    const row = { type: 'attachment', uuid: 'row-steer', sessionId: SESSION, attachment,
      rendered: [{ content: '模型收到的内部提示' }] }
    await writeFile(file, jsonl(user('original', '原问题')))
    const start = await readTerminalTranscript(SESSION, config)
    await appendFile(file, jsonl({ ...row, sessionId: OTHER }, { ...row, agentId: 'subagent' }, { ...row, isSidechain: true },
      { ...row, attachment: { ...attachment, origin: { kind: 'task-notification' } } },
      { ...row, attachment: { ...attachment, humanTurn: false } }, row, assistant('reply', '已检查')))
    const message = { id: 'steer', kind: 'user', text: '优化平台侧', promptSource: 'queued', steering: 'currentTurn', sentAt: Date.parse(timestamp) }
    const next = await readTerminalTranscript(SESSION, config, { after: start.after })
    expect(next.entries).toEqual([message, expect.objectContaining({ kind: 'assistant', text: '已检查' })])
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([...start.entries, ...next.entries])
  })

  describe('回退与撤回重发', () => {
    const link = <T extends object>(parentUuid: string | null, row: T) => ({ parentUuid, ...row })
    const ids = (page: { entries: { id: string }[] }) => page.entries.map(({ id }) => id)
    const answer = (id: string) => assistant(id, '回复 ' + id)

    it('快照、翻页都跳过已回退的旧分支，多次回退只留最终分支', async () => {
      const turn = Array.from({ length: 450 }, (_, i) => link(i ? `a${i - 1}` : 'b', answer(`a${i}`)))
      await writeFile(file, jsonl(link(null, user('a', '一')), link('a', answer('a-r')),
        link('a-r', user('dead1', '错字')), link('dead1', answer('dead1-r')), link('a-r', user('dead2', '又错')),
        link('a-r', user('b', '二')), ...turn, link('a449', user('dead3', '再错')), link('dead3', answer('dead3-r')),
        link('a449', user('c', '三'))))
      const latest = await readTerminalTranscript(SESSION, config)
      const older = await readTerminalTranscript(SESSION, config, { before: latest.before })
      const all = [...ids(older), ...ids(latest)].map((id) => id.replace(':block:0', ''))
      expect(all).toEqual(['a', 'a-r', 'b', ...turn.map(({ uuid }) => uuid), 'c'])
      expect(older.before).toBeUndefined()
    })

    it('首条提问撤回重发后 parentUuid 为 null，只保留重发的内容', async () => {
      await writeFile(file, jsonl(link(null, user('dead', '错字')), link('dead', { uuid: 'x', type: 'attachment', sessionId: SESSION }),
        link(null, user('first', '正确')), link('first', answer('r'))))
      const page = await readTerminalTranscript(SESSION, config)
      expect(ids(page)).toEqual(['first', 'r:block:0'])
      expect(page.before).toBeUndefined()
    })

    it('增量读到回退时给出首条失效记录，同页内已作废的内容直接不返回', async () => {
      await writeFile(file, jsonl(link(null, user('a', '一')), link('a', answer('a-r')), link('a-r', user('dead', '二')), link('dead', answer('dead-r'))))
      const start = await readTerminalTranscript(SESSION, config)
      await appendFile(file, jsonl(link('dead-r', answer('dead-late')), link('a-r', user('b', '三'))))
      const next = await readTerminalTranscript(SESSION, config, { after: start.after })
      expect(next).toMatchObject({ rewindFrom: 'dead', entries: [{ id: 'b' }] })
      expect(next.reset).toBeUndefined()
      await appendFile(file, jsonl(link('b', user('dead4', '错')), link('b', user('d', '对'))))
      const inside = await readTerminalTranscript(SESSION, config, { after: next.after })
      expect(ids(inside)).toEqual(['d'])
      expect(inside.rewindFrom).toBeUndefined()
    })

    it('并行工具结果、通知和找不到父行的提问不当作回退', async () => {
      const result = (id: string) => user(id, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])
      await writeFile(file, jsonl(link(null, user('a', '一')), link('a', answer('t1')), link('t1', answer('t2')),
        link('t1', result('r1')), link('t2', result('r2')), link('r2', user('b', '二')),
        link('a', { ...user('n', '通知'), origin: { kind: 'task-notification' } }), link('missing', user('c', '三'))))
      expect(ids(await readTerminalTranscript(SESSION, config)).filter((id) => !id.includes(':'))).toEqual(['a', 'b', 'c'])
    })
  })

  it('增量页报告排队输入被整体退回，之后重新入队的不受影响', async () => {
    const row = { type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, content: '引导' }
    const pop = { ...row, operation: 'popAll' }
    await writeFile(file, jsonl(user('u', '问'), row))
    const start = await readTerminalTranscript(SESSION, config)
    await appendFile(file, jsonl({ ...pop, agentId: 'task' }))
    const other = await readTerminalTranscript(SESSION, config, { after: start.after })
    expect(other.queuePopped).toBeUndefined()
    await appendFile(file, jsonl(pop))
    const popped = await readTerminalTranscript(SESSION, config, { after: other.after })
    expect(popped.queuePopped).toBe('all')
    await appendFile(file, jsonl(pop, row))
    expect((await readTerminalTranscript(SESSION, config, { after: popped.after })).queuePopped).toBe('earlier')
    expect((await readTerminalTranscript(SESSION, config)).queuePopped).toBeUndefined()
  })

  it('带图引导的附件用内容块保存，正文、图片数和图片与普通消息一致', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cA==' } }
    const attachment = { type: 'queued_command', commandMode: 'prompt', humanTurn: true, origin: { kind: 'human' }, source_uuid: 'steer',
      prompt: [{ type: 'text', text: '[Image #2] 看这里' }, image] }
    await writeFile(file, jsonl({ type: 'attachment', uuid: 'row', sessionId: SESSION, attachment }))
    expect((await readTerminalTranscript(SESSION, config, { includeImages: true })).entries).toEqual([{
      id: 'steer', kind: 'user', text: '[Image #2] 看这里', promptSource: 'queued', steering: 'currentTurn',
      imageCount: 1, images: ['data:image/png;base64,cA=='],
    }])
  })

  it('同一会话在两个项目目录里都有文件时，按 Hook 上报的目录读取，上报无效时退回查找', async () => {
    const moved = path.join(config, 'projects', '-moved')
    await mkdir(moved)
    await writeFile(file, jsonl(user('old', '旧目录')))
    const current = path.join(moved, `${SESSION}.jsonl`)
    const read = (observed?: string) => readTerminalTranscript(SESSION, config, undefined, undefined, undefined, observed)
    expect((await read(current)).entries).toMatchObject([{ id: 'old' }])
    await writeFile(current, jsonl(user('new', '新目录')))
    expect((await read()).unavailable).toBe(true)
    expect((await read(current)).entries).toMatchObject([{ id: 'new' }])
    expect((await read(path.join(moved, `${OTHER}.jsonl`))).unavailable).toBe(true)
  })

  it.runIf(process.platform === 'win32')('Hook 上报的项目目录与磁盘大小写不同时仍能读取，并与查找到的路径共用游标', async () => {
    const disk = path.join(config, 'projects', 'd--code-cop')
    await mkdir(disk)
    const current = path.join(disk, `${SESSION}.jsonl`)
    await writeFile(current, jsonl(user('first', '首条消息')))
    const observed = path.join(config, 'projects', 'D--code-cop', `${SESSION}.jsonl`)
    const resolved: string[] = []
    const first = await readTerminalTranscript(SESSION, config, undefined, (main) => resolved.push(main), undefined, observed)
    expect(first.entries).toMatchObject([{ id: 'first' }])
    expect(resolved).toEqual([current])
    await appendFile(current, jsonl(user('second', '第二条')))
    const next = await readTerminalTranscript(SESSION, config, { after: first.after })
    expect(next.reset).toBeUndefined()
    expect(next.entries).toMatchObject([{ id: 'second' }])
  })

  it('从文件尾读取，向前分页按原顺序返回，并可用原增量游标补读', async () => {
    const rows = Array.from({ length: 815 }, (_, i) => user(`u${i}`, `正文 👋 ${i}`))
    await writeFile(file, jsonl(...rows))
    vi.stubEnv('CLAUDE_CONFIG_DIR', config)
    const latest = await readTerminalTranscript(SESSION)
    const middle = await readTerminalTranscript(SESSION, config, { before: latest.before })
    const first = await readTerminalTranscript(SESSION, config, { before: middle.before })
    expect(latest.entries).toHaveLength(400)
    expect(middle.entries).toHaveLength(400)
    expect(first.before).toBeUndefined()
    expect(middle.after).toBeUndefined()
    expect([...first.entries, ...middle.entries, ...latest.entries]).toEqual(rows.map(({ uuid }, i) => ({
      id: uuid, kind: 'user', text: `正文 👋 ${i}`,
    })))

    await appendFile(file, jsonl(user('next', '追加')))
    const next = await readTerminalTranscript(SESSION, config, { after: latest.after })
    expect(next).toEqual({ entries: [{ id: 'next', kind: 'user', text: '追加' }], after: expect.any(String) })
    expect(await readTerminalTranscript(SESSION, config, { after: next.after })).toEqual({ entries: [], after: next.after })
  })

  it('快速打开只回最近一小页，向前常规翻页可无缝补齐，有效游标的增量不受影响', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => user(`u${i}`, `正文 ${i}`))
    await writeFile(file, jsonl(...rows))
    const quick = await readTerminalTranscript(SESSION, config, { quick: true })
    expect(quick.entries).toHaveLength(80)
    expect(quick.entries[0]).toMatchObject({ id: 'u220' })
    const earlier = await readTerminalTranscript(SESSION, config, { before: quick.before })
    expect(earlier.entries).toHaveLength(220)
    expect(earlier.before).toBeUndefined()
    expect([...earlier.entries, ...quick.entries].map(({ id }) => id)).toEqual(rows.map(({ uuid }) => uuid))

    await appendFile(file, jsonl(...Array.from({ length: 90 }, (_, i) => user(`n${i}`, `追加 ${i}`))))
    const next = await readTerminalTranscript(SESSION, config, { after: quick.after, quick: true })
    expect(next.entries).toHaveLength(90)
    // 游标失效时按快速页重新给出最近记录。
    const reset = await readTerminalTranscript(SESSION, config, { after: 'bad.cursor', quick: true })
    expect(reset).toMatchObject({ reset: true })
    expect(reset.entries).toHaveLength(80)
  })

  it('快速页的单条图片超过页内图片限额时仍返回这一条', async () => {
    const image = 'A'.repeat(1536 * 1024)
    await writeFile(file, jsonl(user('old', '更早'), user('shot', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }])))
    const quick = await readTerminalTranscript(SESSION, config, { quick: true, includeImages: true })
    expect(quick.entries).toEqual([expect.objectContaining({ id: 'shot', imageCount: 1, images: [expect.any(String)] })])
    expect((await readTerminalTranscript(SESSION, config, { before: quick.before })).entries).toEqual([expect.objectContaining({ id: 'old' })])
  })

  it('最近一轮包含大量工具记录时，初次读取也能显示前几轮的对话', async () => {
    const turns = Array.from({ length: 6 }, (_, i) => [user(`u${i}`, `问题 ${i}`), assistant(`a${i}`, `回复 ${i}`)]).flat()
    const calls = Array.from({ length: 115 }, (_, i) => [
      assistant(`call${i}`, [{ type: 'tool_use', id: `tool${i}`, name: 'Bash', input: { command: 'pwd' } }]),
      { ...user(`result${i}`, [{ type: 'tool_result', tool_use_id: `tool${i}`, content: '输出'.repeat(1_000) }]),
        extra: 'x'.repeat(35_000) },
    ]).flat()
    await writeFile(file, jsonl(...turns, user('current', '最新问题'), ...calls, assistant('answer', '最新回复')))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.before).toBeUndefined()
    expect(latest.entries.filter(({ kind }) => kind === 'user').map(({ id }) => id))
      .toEqual(['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'current'])
    expect(latest.entries.at(-1)).toMatchObject({ kind: 'assistant', text: '最新回复' })
  })

  it('还原技能名称和参数，过滤展开提示与本地命令', async () => {
    const command = (name: string) => '<command-message>' + name + '</command-message>\n<command-name>/' + name +
      '</command-name>\n<command-args>all</command-args>'
    await writeFile(file, jsonl(user('shown', command('qn-package')), user('hidden', command('login')),
      user('setting', command('model')), { ...user('meta', 'skill body'), isMeta: true }))
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([
      { kind: 'user', id: 'shown', text: '/qn-package all' },
    ])
  })

  it('终端里用 ! 执行的命令显示输入和输出，不把标签当成提问', async () => {
    const at = '2026-12-18T08:00:00.000Z'
    await writeFile(file, jsonl(
      user('in', '<bash-input>echo hi</bash-input>'),
      { ...user('out', '<bash-stdout>\u001b[32mhi\u001b[0m</bash-stdout><bash-stderr></bash-stderr>'), timestamp: at },
      user('in2', '<bash-input>true</bash-input>'),
      user('empty', '<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
      user('ask', '<bash-stdout> 是什么标签？'),
    ))
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([
      { kind: 'user', id: 'in', text: '!echo hi' },
      { kind: 'assistant', id: 'out', text: '```\nhi\n```', completedAtMs: Date.parse(at) },
      { kind: 'user', id: 'in2', text: '!true' },
      { kind: 'user', id: 'ask', text: '<bash-stdout> 是什么标签？' },
    ])
  })

  it('名单之外的 CLI 本地命令不显示成提问，技能和自定义命令照常显示', async () => {
    await writeFile(file, jsonl(
      user('local', '<command-name>/new-local</command-name>\n<command-message>new-local</command-message>\n<command-args></command-args>'),
      user('stdout', '<local-command-stdout>完成</local-command-stdout>'),
      { ...user('skill', '<command-message>deploy</command-message>\n<command-name>/deploy</command-name>'), origin: { kind: 'human' } },
    ))
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([{ kind: 'user', id: 'skill', text: '/deploy' }])
  })

  it('额度用尽、登录失效等没有 API Error 前缀的失败也显示出来', async () => {
    const synthetic = (uuid: string, text: string, failed?: true) => ({ uuid, type: 'assistant', sessionId: SESSION,
      ...(failed ? { isApiErrorMessage: true } : {}), message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
    await writeFile(file, jsonl(synthetic('limit', "You've hit your 5-hour limit", true),
      synthetic('blank', '', true), synthetic('none', 'No response requested.')))
    expect((await readTerminalTranscript(SESSION, config)).entries).toEqual([
      { id: 'limit', kind: 'apiError', text: "You've hit your 5-hour limit" },
    ])
  })

  it('用量只取最近的主会话请求，压缩后清空，历史页不覆盖读数', async () => {
    const reply = (input: number, model = 'claude-sonnet-5-5') => ({
      ...assistant(String(input), 'ok'), message: { model, content: 'ok', usage: {
        input_tokens: input, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 20,
      } },
    })
    await writeFile(file, jsonl(reply(1), ...Array.from({ length: 401 }, (_, i) => user(String(i), 'a')),
      reply(2), reply(30), { ...reply(3), isSidechain: true }, { ...reply(4), agentId: 'child' },
      { ...reply(5), sessionId: OTHER }, reply(6, '<synthetic>'), reply(-1)))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.tokenUsage).toMatchObject({ estimated: true, modelContextWindow: 1_000_000, autoCompactWindow: 400_000,
      last: { totalTokens: 200, inputTokens: 180, cachedInputTokens: 100, cacheWriteInputTokens: 50, outputTokens: 20 } })
    expect((await readTerminalTranscript(SESSION, config, { before: latest.before })).tokenUsage).toBeUndefined()
    await appendFile(file, jsonl(reply(10), { type: 'system', subtype: 'compact_boundary' }))
    const compact = await readTerminalTranscript(SESSION, config, { after: latest.after })
    expect(compact.tokenUsage).toBeNull()
    expect((await readTerminalTranscript(SESSION, config)).tokenUsage).toBeNull()
    await appendFile(file, jsonl(reply(1), reply(10, 'custom')))
    const next = await readTerminalTranscript(SESSION, config, { after: compact.after })
    expect(next.tokenUsage).toMatchObject({ modelContextWindow: null, last: { totalTokens: 180 } })
    expect((await readTerminalTranscript(SESSION, config, { after: next.after })).tokenUsage).toBeUndefined()
  })

  it('快照和增量只取主会话最后确认的模型，翻旧页不回退', async () => {
    const reply = (model: string) => ({ ...assistant(model, 'ok'), message: { model, content: 'ok' } })
    const timestamp = '2026-12-11T10:00:00.000Z'
    await writeFile(file, jsonl(reply('old'), ...Array.from({ length: 402 }, (_, i) => user(String(i), 'a')),
      reply('first'), { ...reply('Gateway/v2'), timestamp }, reply('<synthetic>'),
      { ...reply('other'), sessionId: OTHER }, { ...reply('side'), isSidechain: true }))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.reportedModel).toEqual({ id: 'Gateway/v2', at: Date.parse(timestamp) })
    expect(latest.entries.filter((entry) => entry.kind === 'assistant')).toMatchObject([
      { model: 'first' }, { model: 'Gateway/v2' },
    ])
    const earlier = await readTerminalTranscript(SESSION, config, { before: latest.before })
    expect(earlier.reportedModel).toBeUndefined()
    expect(earlier.entries[0]).toMatchObject({ kind: 'assistant', model: 'old' })
    await appendFile(file, jsonl(reply('next'), user('out', '<local-command-stdout>Set model to \x1b[1mopus\x1b[22m</local-command-stdout>'),
      user('request', '<command-name>/model</command-name><command-args>haiku</command-args>')))
    expect((await readTerminalTranscript(SESSION, config, { after: latest.after })).reportedModel?.id).toBe('opus')
  })

  it('读取 CLI 保存默认模型的回执和粘贴正文，忽略未配对的反引号', async () => {
    await writeFile(file, jsonl(
      user('model', '<local-command-stdout>Set model to `instruct-v4-flash[1m]` and saved as your default for new sessions\n     ANTHROPIC_MODEL is set to `other`</local-command-stdout>'),
      user('speed', '<local-command-stdout>Fast mode ON</local-command-stdout>'),
      { ...user('side', '<local-command-stdout>Fast mode OFF</local-command-stdout>'), isSidechain: true },
      user('effort', '<local-command-stdout>Set effort level to medium (this session only): Balanced</local-command-stdout>'),
      user('bad', '<local-command-stdout>Set model to `other</local-command-stdout>'),
      user('msg', '<pasted_content id="abc">\nhello\nworld\n</pasted_content id="abc">'),
    ))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.reportedFastMode?.enabled).toBe(true)
    expect(page.reportedEffort?.level).toBe('medium')
    expect(page.reportedModel?.id).toBe('instruct-v4-flash[1m]')
    expect(page.entries).toEqual([
      { id: 'model', kind: 'modelSwitch', model: 'instruct-v4-flash[1m]' },
      { id: 'effort', kind: 'effortSwitch', effort: 'medium' },
      { id: 'msg', kind: 'user', text: 'hello\nworld' },
    ])
    await appendFile(file, jsonl(user('label', '<local-command-stdout>Set model to Opus 5.5 and saved as your default for new sessions</local-command-stdout>')))
    expect((await readTerminalTranscript(SESSION, config, { after: page.after })).reportedModel?.id).toBe('Opus 5.5')
  })

  it('/effort status 的回执记为当前档位，不生成切换提示，自动档只取实际档位', async () => {
    const status = (id: string, text: string) => user(id, '<local-command-stdout>' + text + '</local-command-stdout>')
    await writeFile(file, jsonl(status('s1', 'Current effort level: high (Comprehensive implementation with extensive testing and documentation)')))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.reportedEffort?.level).toBe('high')
    expect(page.entries.some((entry) => entry.kind === 'effortSwitch')).toBe(false)
    await appendFile(file, jsonl(status('s2', 'Effort level: auto (currently medium)')))
    const next = await readTerminalTranscript(SESSION, config, { after: page.after })
    expect(next.reportedEffort?.level).toBe('medium')
    await appendFile(file, jsonl(status('s3', 'Effort level: auto')))
    expect((await readTerminalTranscript(SESSION, config, { after: next.after })).reportedEffort).toBeUndefined()
  })

  it('历史和增量只记录成功的切换，取消、请求和其他会话不生成提示', async () => {
    const result = (id: string, value: string) => user(id, '<local-command-stdout>' + value + '</local-command-stdout>')
    await writeFile(file, jsonl(
      result('m', 'Set model to Sonnet 5.5'),
      result('e', 'Set effort level to high (this session only)'),
      result('saved', 'Set effort level to low (saved as your default for new sessions): Quick'),
      result('env', 'Not applied: CLAUDE_CODE_EFFORT_LEVEL=high overrides effort this session, and max is session-only (nothing saved)'),
      ...Array.from({ length: 400 }, (_, i) => user(String(i), '正文')),
    ))
    const page = await readTerminalTranscript(SESSION, config)
    const older = await readTerminalTranscript(SESSION, config, { before: page.before })
    expect(older.reportedModel).toBeUndefined()
    expect(older.reportedEffort).toBeUndefined()
    expect(older.entries).toEqual([
      { id: 'm', kind: 'modelSwitch', model: 'Sonnet 5.5' },
      { id: 'e', kind: 'effortSwitch', effort: 'high' },
      { id: 'saved', kind: 'effortSwitch', effort: 'low' },
    ])
    await appendFile(file, jsonl(
      user('request', '<command-name>/model</command-name><command-args>opus</command-args>'),
      result('cancel', 'Kept model as Sonnet 5.5'),
      { ...result('other', 'Set model to haiku'), sessionId: OTHER },
      { ...result('side', 'Set model to haiku'), isSidechain: true },
      result('done', 'Set model to Opus 5.5'),
    ))
    const next = await readTerminalTranscript(SESSION, config, { after: page.after })
    expect(next.entries).toEqual([{ id: 'done', kind: 'modelSwitch', model: 'Opus 5.5' }])
  })

  it('多图消息从来源记录带回文件名，不带目录，数量或轮次不符时忽略', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }
    const sources = (uuid: string, promptId: string, ...paths: string[]) => ({
      ...user(uuid, [{ type: 'text', text: paths.map((item) => `[Image: source: ${item}]`).join('\n') }]), isMeta: true, promptId })
    const shot = (id: string) => ({ ...user(id, [{ type: 'text', text: '只看 [b.png]' }, image, image]), promptId: id })
    await writeFile(file, jsonl(
      shot('p1'), { uuid: 'gap', type: 'attachment', sessionId: SESSION, attachment: { type: 'environment' } },
      sources('s1', 'p1', 'D:\\private\\a.png, original 1256x2760, displayed at 910x2000. Multiply coordinates by 1.38 to map to original image.', '/private/b [1].png'),
      shot('p2'), sources('s2', 'p2', '/private/a.png'),
      shot('p3'), sources('s3', 'other', '/private/a.png', '/private/b.png')))
    const { entries } = await readTerminalTranscript(SESSION, config, { includeImages: true })
    expect(entries.map((entry) => [entry.id, entry.kind === 'user' && entry.imageNames]))
      .toEqual([['p1', ['a.png', 'b [1].png']], ['p2', undefined], ['p3', undefined]])
    expect(JSON.stringify(entries)).not.toContain('private')
  })

  it('只按需返回主会话用户的内嵌图片，图片来源不安全或不完整时整组保留数量', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }
    const url = { type: 'image', source: { type: 'url', url: 'https://example.org/a.png' } }
    const timestamp = '2026-12-11T10:00:00.000Z'
    await writeFile(file, jsonl(user('u', [image, { type: 'text', text: '正文' }]),
      { ...user('other', [image]), sessionId: OTHER }, { ...user('meta', [image]), isMeta: true },
      user('mixed', [url, image]), user('svg', [{ ...image, source: { ...image.source, media_type: 'image/svg+xml' } }]),
      user('bad', [{ ...image, source: { ...image.source, data: '???=' } }]),
      { ...assistant('answer', '回复'), timestamp }))
    expect((await readTerminalTranscript(SESSION, config)).entries[0]).not.toHaveProperty('images')
    const page = await readTerminalTranscript(SESSION, config, { includeImages: true })
    expect(page.entries).toEqual([
      { id: 'u', kind: 'user', text: '正文', imageCount: 1, images: ['data:image/png;base64,iVBORw0KGgo='] },
      { id: 'mixed', kind: 'user', text: '', imageCount: 2 },
      { id: 'svg', kind: 'user', text: '', imageCount: 1 },
      { id: 'bad', kind: 'user', text: '', imageCount: 1 },
      { id: 'answer:block:0', kind: 'assistant', messageId: 'msg-a', text: '回复', completedAtMs: Date.parse(timestamp) },
    ])
  })

  it('图片单独分页且超限单行不会卡住前后游标', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(2 * 1024 * 1024) } }
    const read = (position = {}) => readTerminalTranscript(SESSION, config, { ...position, includeImages: true })
    await writeFile(file, '')
    const start = await read()
    await appendFile(file, jsonl(user('1', [image]), user('2', [image])))
    const first = await read({ after: start.after })
    expect(first.entries.map((entry) => entry.id)).toEqual(['1'])
    expect(first.entries[0]).toHaveProperty('images')
    const second = await read({ after: first.after })
    expect(second.entries.map((entry) => entry.id)).toEqual(['2'])
    const latest = await read()
    expect(latest.entries.map((entry) => entry.id)).toEqual(['2'])
    expect((await read({ before: latest.before })).entries.map((entry) => entry.id)).toEqual(['1'])
    await appendFile(file, jsonl(user('large', [image, image]), user('end', '继续')))
    const fallback = await read({ after: second.after })
    expect(fallback.entries).toEqual([{ id: 'large', kind: 'user', imageCount: 2, text: '' }])
    expect((await read({ after: fallback.after })).entries[0]?.id).toBe('end')
  })

  it('在 UTF-8 多字节和读取块边界上保留半行，跳过坏行并继续分页', async () => {
    const oversized = user('large', [
      { type: 'text', text: '含图' },
      { type: 'image', source: { type: 'base64', data: 'x'.repeat(70_000) } },
    ])
    const complete = Buffer.from(jsonl(user('increment', '后来 🚀')))
    const split = complete.indexOf(Buffer.from('🚀')) + 2
    await writeFile(file, Buffer.concat([Buffer.from(jsonl(oversized) + '{ malformed\n'), complete.subarray(0, split)]))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.entries).toEqual([{ id: 'large', kind: 'user', text: '含图', imageCount: 1 }])
    expect((await readTerminalTranscript(SESSION, config, { after: latest.after })).entries).toEqual([])
    await appendFile(file, complete.subarray(split))
    await appendFile(file, jsonl(...Array.from({ length: 104 }, (_, i) => user(`live${i}`, String(i)))))
    const later = await readTerminalTranscript(SESSION, config, { after: latest.after })
    const tail = await readTerminalTranscript(SESSION, config, { after: later.after })
    expect(later.entries[0]).toEqual({ id: 'increment', kind: 'user', text: '后来 🚀' })
    expect(later.entries.at(-1)?.id).toBe('live98')
    expect(tail.entries.map(({ id }) => id)).toEqual(['live99', 'live100', 'live101', 'live102', 'live103'])
  })

  it('空文件返回可跟读的游标，未写换行时保留完整 JSON 文本', async () => {
    await writeFile(file, '')
    const empty = await readTerminalTranscript(SESSION, config)
    expect(empty).toEqual({ entries: [], after: expect.any(String) })
    await appendFile(file, JSON.stringify(user('one', '稍后完成')))
    const partial = await readTerminalTranscript(SESSION, config, { after: empty.after })
    expect(partial.entries).toEqual([])
    expect(partial.incompleteTail).toBe(true)
    expect((await readTerminalTranscript(SESSION, config, { after: partial.after })).incompleteTail).toBe(true)
    await appendFile(file, '\n')
    const complete = await readTerminalTranscript(SESSION, config, { after: partial.after })
    expect(complete.incompleteTail).toBeUndefined()
    expect(complete.entries).toEqual([{ id: 'one', kind: 'user', text: '稍后完成' }])
  })

  it('长粘贴在去除 CLI 包装后与发送摘要核对，能识别显示范围外的截断', async () => {
    const body = '中英文\u200b 123\t\r\n'.repeat(3000) + '结尾'
    const chat = new ClaudeTerminalChat(config)
    chat.hook({ name: 'SessionStart', sessionId: SESSION })
    const sent = chat.input({ termId: 'term', sessionId: SESSION, revision: chat.revision, sendId: 'send',
      action: 'paste', text: body }, { source: 'hook', state: 'idle' }, () => {})
    expect(sent).toMatchObject({ bodyDigest: expect.stringMatching(/^[\w-]{43}$/) })
    const text = body.replaceAll('\r\n', '\n').replaceAll('\u200b', '').replaceAll('\t', '    ')
    await writeFile(file, jsonl(user('ok', [
      { type: 'image', source: { type: 'base64', data: '不能包含图片原文' } },
      { type: 'text', text: '<system-reminder>不能包含注入说明</system-reminder>' },
      { type: 'text', text: '[Image #42]' },
      { type: 'text', text: `<pasted_content id="1">\n${text}\n</pasted_content id="1">\n<qingcode-project-tool>\n不能包含项目说明\n</qingcode-project-tool>` },
    ]),
      user('cut', text.slice(0, -1))))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries[0]).toMatchObject({ id: 'ok', bodyDigest: sent.bodyDigest })
    expect(page.entries[1]).toMatchObject({ id: 'cut', bodyDigest: expect.not.stringMatching(sent.bodyDigest!) })
    expect(page.entries[0]).toMatchObject({ imageCount: 1, text: ('[Image #42]\n' + text).slice(0, 16_383) + '…' })
    expect(JSON.stringify(page)).not.toContain('不能包含')
  })

  it('伪造、串用、截断和替换后的游标回到最新快照', async () => {
    await writeFile(file, jsonl(user('old', 'x'.repeat(2_000))))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.after).toBeDefined()
    for (const cursor of [{ after: latest.after + 'x' }, { before: latest.after }, { before: 'x', after: latest.after }]) {
      expect(await readTerminalTranscript(SESSION, config, cursor)).toEqual({ ...latest, reset: true })
    }
    const otherFile = path.join(project, `${OTHER}.jsonl`)
    await writeFile(otherFile, jsonl({ ...user('other', '另一个会话'), sessionId: OTHER }))
    expect(await readTerminalTranscript(OTHER, config, { after: latest.after }))
      .toMatchObject({ reset: true, entries: [{ id: 'other' }] })

    await writeFile(file, jsonl(user('shorter', 'x')))
    const shortened = await readTerminalTranscript(SESSION, config, { after: latest.after })
    expect(shortened).toMatchObject({ reset: true, entries: [{ id: 'shorter' }] })
    const replacement = path.join(project, 'replacement')
    await writeFile(replacement, jsonl(user('replace', 'x'.repeat(3_000))))
    await rename(replacement, file)
    expect(await readTerminalTranscript(SESSION, config, { after: shortened.after }))
      .toMatchObject({ reset: true, entries: [{ id: 'replace' }] })
  })

  it('原文件增长后仍用边界内容识别原地重写', async () => {
    await writeFile(file, jsonl(user('old', 'x'.repeat(9_000))))
    const latest = await readTerminalTranscript(SESSION, config)
    await writeFile(file, jsonl(user('rewritten', 'y'.repeat(10_000))))
    expect(await readTerminalTranscript(SESSION, config, { after: latest.after }))
      .toMatchObject({ reset: true, entries: [{ id: 'rewritten' }] })
  })

  it('续接后首次提交只更新修改时间时，游标继续有效，只返回新增记录', async () => {
    await writeFile(file, jsonl(user('old', '旧问题'), assistant('reply', '旧回复'), user('recent', '最近')))
    const latest = await readTerminalTranscript(SESSION, config, { quick: true })
    const touched = new Date(Date.now() + 60_000)
    await utimes(file, touched, touched)
    const idle = await readTerminalTranscript(SESSION, config, { after: latest.after, quick: true })
    expect(idle).toMatchObject({ entries: [], after: latest.after })
    expect(idle.reset).toBeUndefined()

    await appendFile(file, jsonl(user('sent', '刚发送的消息')))
    const next = await readTerminalTranscript(SESSION, config, { after: idle.after, quick: true })
    expect(next.reset).toBeUndefined()
    expect(next.entries.map(({ id }) => id)).toEqual(['sent'])
  })

  it('大小不变的原地重写仍按边界内容识别', async () => {
    await writeFile(file, jsonl(user('old', '甲')))
    const latest = await readTerminalTranscript(SESSION, config)
    await writeFile(file, jsonl(user('new', '乙')))
    expect(await readTerminalTranscript(SESSION, config, { after: latest.after }))
      .toMatchObject({ reset: true, entries: [{ id: 'new' }] })
  })

  it('响应达到字节上限时从实际返回的位置接着读取', async () => {
    const rows = Array.from({ length: 48 }, (_, i) => user(`large${i}`, '汉字'.repeat(9_000)))
    await writeFile(file, jsonl(...rows))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.entries.length).toBeLessThan(rows.length)
    expect(latest.before).toBeDefined()
    const older = await readTerminalTranscript(SESSION, config, { before: latest.before })
    expect([...older.entries, ...latest.entries].map(({ id }) => id)).toEqual(rows.map(({ uuid }) => uuid))
  })

  it.each([
    ['条目数', Array.from({ length: 415 }, (_, i) => ({ type: 'text', text: `内容 ${i}` }))],
    ['字节数', Array.from({ length: 64 }, (_, i) => ({ type: 'text', text: `${i} ${'汉字'.repeat(7_000)}` }))],
  ])('一条记录达到分页%s上限时，从行内位置双向续读', async (_limit, content) => {
    await writeFile(file, '')
    const empty = await readTerminalTranscript(SESSION, config)
    await appendFile(file, jsonl(user('start', '开始'), assistant('multi', content), user('end', '结束')))
    const expected = ['start', ...content.map((_, i) => `multi:block:${i}`), 'end']

    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.before).toBeDefined()
    let older = latest
    let history = latest.entries
    for (let i = 0; older.before && i < 10; i++) {
      older = await readTerminalTranscript(SESSION, config, { before: older.before })
      history = [...older.entries, ...history]
    }
    expect(older.before).toBeUndefined()
    expect(history.map(({ id }) => id)).toEqual(expected)

    let after = empty.after
    const followed = []
    for (let i = 0; i < 10; i++) {
      const next = await readTerminalTranscript(SESSION, config, { after })
      expect(next.reset).toBeUndefined()
      followed.push(...next.entries)
      if (after === next.after) break
      after = next.after
    }
    expect(followed.map(({ id }) => id)).toEqual(expected)
  })

  it('拒绝无效会话 ID、重复文件和仅出现在子代理目录的文件', async () => {
    const nested = path.join(project, SESSION, 'subagents')
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(nested, `${SESSION}.jsonl`), jsonl(user('child', 'child')))
    const unavailable = { entries: [], unavailable: true }
    expect(await readTerminalTranscript('../not-a-session', config)).toEqual(unavailable)
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
    if (process.platform !== 'win32') {
      await writeFile(path.join(project, `${SESSION}\n.jsonl`), jsonl(user('bad', 'bad')))
      expect(await readTerminalTranscript(`${SESSION}\n`, config)).toEqual(unavailable)
    }
    await writeFile(file, jsonl(user('real', 'real')))
    const duplicate = path.join(config, 'projects', '-duplicate')
    await mkdir(duplicate)
    await writeFile(path.join(duplicate, `${SESSION}.jsonl`), jsonl(user('duplicate', 'duplicate')))
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
  })

  it.skipIf(process.platform === 'win32')('拒绝文件、项目目录、projects 目录和配置目录的链接', async () => {
    const unavailable = { entries: [], unavailable: true }
    const external = path.join(config, 'external')
    await writeFile(external, jsonl(user('external', 'external')))
    await symlink(external, file)
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
    await rm(file)
    await link(external, file)
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
    await rm(file)
    const movedProject = path.join(config, 'moved-project')
    await rename(project, movedProject)
    await writeFile(path.join(movedProject, path.basename(file)), jsonl(user('real', 'real')))
    await symlink(movedProject, project)
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
    await rm(project)
    await rename(movedProject, project)
    const alias = path.join(config, 'config-alias')
    await symlink(config, alias)
    expect(await readTerminalTranscript(SESSION, alias)).toEqual(unavailable)
    const projects = path.dirname(project)
    const movedProjects = path.join(config, 'moved-projects')
    await rename(projects, movedProjects)
    await symlink(movedProjects, projects)
    expect(await readTerminalTranscript(SESSION, config)).toEqual(unavailable)
  })

  it('仅将可唯一配对的后台启动回执标记为异步', async () => {
    const result = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: 'launched' })
    const toolUseResult = { status: 'async_launched' }
    await writeFile(file, jsonl(
      { ...user('single', [result('one')]), toolUseResult },
      { ...user('multi', [result('two'), result('three')]), toolUseResult },
    ))
    const { entries } = await readTerminalTranscript(SESSION, config)
    expect(entries.map((entry) => entry.kind === 'toolResult' && entry.background)).toEqual([true, undefined, undefined])
  })

  it('成功命令补上退出码 0，后台、中断和含义不明的结果不算通过', async () => {
    const run = (id: string, toolUseResult: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ ...user('r-' + id, [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...extra }]), toolUseResult })
    const bash = { stdout: 'ok', stderr: '', interrupted: false }
    await writeFile(file, jsonl(
      run('pass', bash),
      run('silent', { ...bash, stdout: '' }),
      run('background', { ...bash, backgroundTaskId: 'b1' }),
      run('stopped', { ...bash, interrupted: true }),
      run('grep', { ...bash, returnCodeInterpretation: 'No matches found' }),
      run('pipe', { ...bash, hiddenRunFailure: true }),
      run('error', bash, { is_error: true }),
      run('read', { type: 'text' }),
    ))
    const { entries } = await readTerminalTranscript(SESSION, config)
    expect(entries.map((entry) => entry.kind === 'toolResult' && entry.exitCode))
      .toEqual([0, 0, undefined, undefined, undefined, undefined, undefined, undefined])
  })

  it('后台任务记录启动时间，结束通知单独返回，监视器事件不算结束', async () => {
    const notice = (id: string, status: string | undefined, summary: string) =>
      `<task-notification>\n<task-id>${id}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>${summary}</summary>\n</task-notification>`
    const enqueue = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, content })
    const started = { ...user('start', [{ type: 'tool_result', tool_use_id: 'run', content: 'Command running in background' }]),
      timestamp: '2026-01-01T00:00:00.000Z', toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }
    await writeFile(file, jsonl(
      started,
      enqueue(notice('b1', 'completed', 'Background command "echo (exit code 9)" completed (exit code 0)')),
      { ...user('n1', notice('b1', 'completed', 'Background command "echo (exit code 9)" completed (exit code 0)')), origin: { kind: 'task-notification' } },
      { type: 'attachment', uuid: 'n2', sessionId: SESSION, attachment: { type: 'queued_command', commandMode: 'task-notification',
        prompt: notice('b2', 'failed', 'Background command "x" failed with exit code 2') } },
      { ...user('stop', [{ type: 'tool_result', tool_use_id: 'stop', content: '{}' }]),
        toolUseResult: { message: 'Successfully stopped task: b3 (pnpm dev)', task_id: 'b3', task_type: 'local_bash' } },
      enqueue(notice('b4', undefined, 'Monitor event: "x"')),
      enqueue('请解释 ' + notice('b5', 'completed', 'x')),
    ))
    const { entries, taskEnds } = await readTerminalTranscript(SESSION, config)
    expect(entries.map(({ kind }) => kind)).toEqual(['toolResult', 'toolResult'])
    expect(entries[0]).toMatchObject({ backgroundTask: { id: 'b1', startedAt: Date.parse('2026-01-01T00:00:00.000Z') } })
    expect(entries[0]).not.toHaveProperty('exitCode')
    expect(new Map(taskEnds?.map((end) => [end.id, end]))).toEqual(new Map([
      ['b3', { id: 'b3', status: 'stopped' }],
      ['b2', { id: 'b2', status: 'failed', exitCode: 2 }],
      ['b1', { id: 'b1', status: 'completed', exitCode: 0 }],
    ]))
  })

  it('后台任务结束通知按位置增量读取，未写完的行留到下次，文件变短后重新查找', async () => {
    const end = (id: string) => ({ type: 'queue-operation', operation: 'enqueue', sessionId: SESSION,
      content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>x</summary>\n</task-notification>` })
    await writeFile(file, jsonl(user('u', 'hi'), end('b1')))
    const first = await readTerminalTaskEnds(SESSION, config)
    expect([...first!.ended]).toEqual(['b1'])
    expect([...(await readTerminalTaskEnds(SESSION, config, undefined, first!.cursor))!.ended]).toEqual([])
    const tail = JSON.stringify(end('b3'))
    await appendFile(file, jsonl(end('b2')) + tail.slice(0, 40))
    const second = await readTerminalTaskEnds(SESSION, config, undefined, first!.cursor)
    expect([...second!.ended]).toEqual(['b2'])
    await appendFile(file, `${tail.slice(40)}\n`)
    const third = await readTerminalTaskEnds(SESSION, config, undefined, second!.cursor)
    expect([...third!.ended]).toEqual(['b3'])
    await writeFile(file, jsonl(end('b4')))
    expect([...(await readTerminalTaskEnds(SESSION, config, undefined, third!.cursor))!.ended]).toEqual(['b4'])
    expect(await readTerminalTaskEnds('00000000-0000-4000-8000-000000000000', config)).toBeUndefined()
  })

  it('返回命令改动的文件，没有补丁的只给路径', async () => {
    const hunks = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }]
    await writeFile(file, jsonl(
      { ...user('r', [{ type: 'tool_result', tool_use_id: 'sed', content: 'ok' }]), toolUseResult: { stdout: 'ok', stderr: '', interrupted: false,
        bashEditDiff: { files: [{ filePath: '/w/a', hunks }, { filePath: '/w/gone', hunks, deleted: true }], moreFiles: 1,
          changedFiles: ['/w/a', '/w/gone', '/w/new'], createdFiles: ['/w/new', '/w/only-created.svg'], deletedFiles: ['/w/gone', '/w/only-deleted'] } } },
      { ...user('none', [{ type: 'tool_result', tool_use_id: 'ls', content: 'ok' }]), toolUseResult: { stdout: 'ok', stderr: '', interrupted: false,
        bashEditDiff: { files: [], moreFiles: 0, unavailable: true } } },
    ))
    const { entries } = await readTerminalTranscript(SESSION, config)
    expect(entries[0]).toMatchObject({ fileChanges: [
      { path: '/w/a', kind: 'update', diff: expect.stringContaining('+b') },
      { path: '/w/gone', kind: 'delete', diff: expect.stringContaining('-a') },
      { path: '/w/new', kind: 'add' },
      { path: '/w/only-created.svg', kind: 'add' },
      { path: '/w/only-deleted', kind: 'delete' },
    ] })
    expect(entries[1]).not.toHaveProperty('fileChanges')
  })

  it('工具调用与结果带记录时间，缺失或无法解析时不写', async () => {
    const at = '2026-12-20T01:02:03.456Z'
    const call = (id: string) => assistant(id, [{ type: 'tool_use', name: 'Read', id, input: {} }])
    const result = (id: string) => user(`${id}-result`, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])
    await writeFile(file, jsonl(
      { ...call('a'), timestamp: at }, { ...result('a'), timestamp: at }, call('b'), result('b'),
      { ...call('c'), timestamp: '昨天' }, { ...result('c'), timestamp: 123 },
    ))
    const { entries } = await readTerminalTranscript(SESSION, config)
    expect(entries).toHaveLength(6)
    expect(entries.slice(0, 2)).toMatchObject([{ kind: 'tool', at: Date.parse(at) }, { kind: 'toolResult', at: Date.parse(at) }])
    for (const entry of entries.slice(2)) expect(entry).not.toHaveProperty('at')
  })

  it('只投影聊天字段，保留混合记录中的真实文本、工具结果和可用补丁', async () => {
    const data = jsonl(
      user('u', [
        { type: 'text', text: '<system-reminder>注入</system-reminder>' },
        { type: 'image', source: { type: 'base64', data: '不传输的图片' } },
        { type: 'text', text: '用户正文\n<qingcode-project-tool>\n注入\n</qingcode-project-tool>' },
      ]),
      { ...user('meta', '注入'), isMeta: true },
      { ...user('summary', '注入'), isCompactSummary: true },
      { ...user('task', '<task-notification>注入</task-notification>'), origin: { kind: 'task-notification' } },
      { ...user('other', '其他会话'), sessionId: OTHER },
      { ...assistant('child', '子代理'), isSidechain: true },
      assistant('a', [
        { type: 'thinking', thinking: '思考', signature: '不传输的签名' },
        { type: 'redacted_thinking', data: '不传输的思考' },
        { type: 'text', text: '答复' },
        { type: 'tool_use', name: 'Bash', id: 'cmd', input: { command: 'echo a', extra: '不传输的参数' } },
        { type: 'tool_use', name: 'Edit', id: 'edit', input: { file_path: 'a.txt', old_string: 'a', new_string: 'b' } },
      ]),
      { ...user('cmd-result', [{ type: 'tool_result', tool_use_id: 'cmd', content: 'Exit code 2', is_error: true }]),
        toolUseResult: { stdout: '标准输出<system-reminder>注入</system-reminder>', stderr: '标准错误' } },
      { ...user('edit-result', [{ type: 'text', text: '注入' }, { type: 'tool_result', tool_use_id: 'edit', content: '已编辑' }]),
        isMeta: true, toolUseResult: { filePath: 'a.txt', originalFile: '不传输的原文件',
          structuredPatch: [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1, lines: ['-a', '+b'] }] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'compact', content: '注入',
        compactMetadata: { trigger: 'auto', preTokens: 381_518, postTokens: 33_676 } },
      { ...user('interrupt', '[Request interrupted by user for tool use]'), isMeta: true },
    )
    await writeFile(file, data)
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.entries).toMatchObject([
      { kind: 'user', id: 'u', text: '用户正文', imageCount: 1 },
      { kind: 'thinking', text: '思考', messageId: 'msg-a' },
      { kind: 'assistant', text: '答复', messageId: 'msg-a' },
      { kind: 'tool', toolId: 'cmd', command: 'echo a' },
      { kind: 'tool', toolId: 'edit', change: { path: 'a.txt', diff: expect.stringContaining('@@ -1,1 +1,1 @@') } },
      { kind: 'toolResult', toolId: 'cmd', text: '标准输出\n标准错误', failed: true, exitCode: 2 },
      { kind: 'toolResult', toolId: 'edit', change: { path: 'a.txt', authoritativeDiff: true, diff: expect.stringContaining('@@ -10,1 +10,1 @@') } },
      { kind: 'compaction', id: 'compact', tokens: { before: 381_518, after: 33_676 } },
      { kind: 'interruption', id: 'interrupt' },
    ])
    expect(JSON.stringify(page)).not.toMatch(/注入|不传输|其他会话|子代理/)
    expect(await readFile(file, 'utf8')).toBe(data)
  })
})
