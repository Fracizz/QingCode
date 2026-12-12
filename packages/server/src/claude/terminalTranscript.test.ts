import { appendFile, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTerminalTranscript } from './terminalTranscript'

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

  it('从文件尾读取，向前分页按原顺序返回，并可用原增量游标补读', async () => {
    const rows = Array.from({ length: 215 }, (_, i) => user(`u${i}`, `正文 👋 ${i}`))
    await writeFile(file, jsonl(...rows))
    vi.stubEnv('CLAUDE_CONFIG_DIR', config)
    const latest = await readTerminalTranscript(SESSION)
    const middle = await readTerminalTranscript(SESSION, config, { before: latest.before })
    const first = await readTerminalTranscript(SESSION, config, { before: middle.before })
    expect(latest.entries).toHaveLength(100)
    expect(middle.entries).toHaveLength(100)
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

  it('快照和增量只取主会话最后确认的模型，翻旧页不回退', async () => {
    const reply = (model: string) => ({ ...assistant(model, 'ok'), message: { model, content: 'ok' } })
    const timestamp = '2026-12-11T10:00:00.000Z'
    await writeFile(file, jsonl(reply('old'), ...Array.from({ length: 102 }, (_, i) => user(String(i), 'a')),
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
      user('model', '<local-command-stdout>Set model to `deepseek-v4-flash[1m]` and saved as your default for new sessions\n     ANTHROPIC_MODEL is set to `other`</local-command-stdout>'),
      user('speed', '<local-command-stdout>Fast mode ON</local-command-stdout>'),
      { ...user('side', '<local-command-stdout>Fast mode OFF</local-command-stdout>'), isSidechain: true },
      user('effort', '<local-command-stdout>Set effort level to medium (this session only): Balanced</local-command-stdout>'),
      user('bad', '<local-command-stdout>Set model to `other</local-command-stdout>'),
      user('msg', '<pasted_content id="abc">\nhello\nworld\n</pasted_content id="abc">'),
    ))
    const page = await readTerminalTranscript(SESSION, config)
    expect(page.reportedFastMode?.enabled).toBe(true)
    expect(page.reportedEffort?.level).toBe('medium')
    expect(page.reportedModel?.id).toBe('deepseek-v4-flash[1m]')
    expect(page.entries).toEqual([
      { id: 'model', kind: 'modelSwitch', model: 'deepseek-v4-flash[1m]' },
      { id: 'effort', kind: 'effortSwitch', effort: 'medium' },
      { id: 'msg', kind: 'user', text: 'hello\nworld' },
    ])
    await appendFile(file, jsonl(user('label', '<local-command-stdout>Set model to Opus 5.5 and saved as your default for new sessions</local-command-stdout>')))
    expect((await readTerminalTranscript(SESSION, config, { after: page.after })).reportedModel?.id).toBe('Opus 5.5')
  })

  it('历史和增量只记录成功的切换，取消、请求和其他会话不生成提示', async () => {
    const result = (id: string, value: string) => user(id, '<local-command-stdout>' + value + '</local-command-stdout>')
    await writeFile(file, jsonl(
      result('m', 'Set model to Sonnet 5.5'),
      result('e', 'Set effort level to high (this session only)'),
      ...Array.from({ length: 100 }, (_, i) => user(String(i), '正文')),
    ))
    const page = await readTerminalTranscript(SESSION, config)
    const older = await readTerminalTranscript(SESSION, config, { before: page.before })
    expect(older.reportedModel).toBeUndefined()
    expect(older.reportedEffort).toBeUndefined()
    expect(older.entries).toEqual([
      { id: 'm', kind: 'modelSwitch', model: 'Sonnet 5.5' },
      { id: 'e', kind: 'effortSwitch', effort: 'high' },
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
    await appendFile(file, '\n')
    expect((await readTerminalTranscript(SESSION, config, { after: partial.after })).entries)
      .toEqual([{ id: 'one', kind: 'user', text: '稍后完成' }])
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

  it('响应达到字节上限时从实际返回的位置接着读取', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => user(`large${i}`, '汉字'.repeat(9_000)))
    await writeFile(file, jsonl(...rows))
    const latest = await readTerminalTranscript(SESSION, config)
    expect(latest.entries.length).toBeLessThan(rows.length)
    expect(latest.before).toBeDefined()
    const older = await readTerminalTranscript(SESSION, config, { before: latest.before })
    expect([...older.entries, ...latest.entries].map(({ id }) => id)).toEqual(rows.map(({ uuid }) => uuid))
  })

  it.each([
    ['条目数', Array.from({ length: 215 }, (_, i) => ({ type: 'text', text: `内容 ${i}` }))],
    ['字节数', Array.from({ length: 32 }, (_, i) => ({ type: 'text', text: `${i} ${'汉字'.repeat(7_000)}` }))],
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
      { type: 'system', subtype: 'compact_boundary', uuid: 'compact', content: '注入' },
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
      { kind: 'compaction', id: 'compact' },
      { kind: 'interruption', id: 'interrupt' },
    ])
    expect(JSON.stringify(page)).not.toMatch(/注入|不传输|其他会话|子代理/)
    expect(await readFile(file, 'utf8')).toBe(data)
  })
})
