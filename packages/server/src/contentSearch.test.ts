import { afterEach, beforeEach, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import type { ContentPage } from '@qn/protocol'
import { ContentSearch, matchExcerpt, searchMessage } from './contentSearch'

let dir: string
let service: ContentSearch
const id = '12345678-1234-1234-1234-123456789012'
const event = (message: string) => ({ type: 'event_msg', payload: { type: 'user_message', message } })
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-search-'))
  service = new ContentSearch(dir)
})
afterEach(() => {
  service.close(1)
  fs.rmSync(dir, { recursive: true, force: true })
})
function write(name: string, lines: unknown[]) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'))
}
const page = (next = false) => service.request(1, { searchId: 'id', query: '青 ABC', cwds: [dir], next },
  false, { codexHome: dir, piRoot: path.join(dir, 'pi'), claudeConfigDir: dir }) as Promise<ContentPage>

it('searches three providers without crossing messages or projects and tolerates a partial tail', async () => {
  const meta = { type: 'session_meta', payload: { id, cwd: dir } }
  write('archived_sessions/rollout-test.jsonl', [meta, '{bad', event('青'), event('ABC'), event('abC青'), '{"unfinished'])
  write('sessions/rollout-other.jsonl', [{ ...meta, payload: { id, cwd: path.dirname(dir) } }, event('青 ABC')])
  write('projects/p/' + id + '.jsonl', [
    { type: 'user', cwd: dir, isMeta: true, message: { role: 'user', content: '青abc' } },
    { type: 'assistant', cwd: dir, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '青ABC' }, { type: 'text', text: '青 AbC' }] } },
  ])
  write('pi/test.jsonl', [{ type: 'session', id, cwd: dir },
    { type: 'message', message: { role: 'user', content: '<file name="file">青ABC</file>\nhi' } },
    { type: 'message', message: { role: 'assistant', content: '青 abc' } }])
  let result = await page()
  const hits = [...result.hits]
  while (!result.done) { result = await page(true); hits.push(...result.hits) }
  expect(hits.map((hit) => hit.agent).sort()).toEqual(['claude', 'codex', 'pi'])
  expect(hits.find((hit) => hit.agent === 'codex')?.archived).toBe(true)
})
it('excludes injected content, binary attachments and tool results and bounds excerpts', () => {
  expect(searchMessage('codex', event('<environment_context>hidden'))).toBeUndefined()
  expect(searchMessage('claude', { type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: 'hidden' } })).toBeUndefined()
  expect(searchMessage('pi', { type: 'message', message: { role: 'toolResult', content: 'hidden' } })).toBeUndefined()
  expect(searchMessage('codex', event('data:image/png;base64,ABC='))).toBeUndefined()
  expect(matchExcerpt('x'.repeat(500000) + 'ABC青', ['abc', '青'])).toBe('x'.repeat(36) + 'ABC青')
})
it('invalidates a running request on cancel', async () => {
  const task = page()
  await service.request(1, { searchId: 'id' }, true)
  expect((await task).done).toBe(true)
  await expect(page(true)).rejects.toThrow()
})

it('finds Codex response_item messages, skips duplicate events and routes a child to its parent', async () => {
  const message = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }, { type: 'input_image', image_url: '青ABC' }] } })
  write('sessions/rollout-child.jsonl', [
    { type: 'session_meta', payload: { id: 'child', cwd: dir, source: { subagent: { thread_spawn: { parent_thread_id: id } } } } },
    message('user', '# AGENTS.md instructions for 青ABC'), message('user', '<environment_context>青ABC'),
    message('developer', '青ABC'), message('user', '青abc'), event('青abc'), message('assistant', 'ABC青'),
  ])
  const result = await page()
  expect(result.hits).toMatchObject([
    { threadId: id, child: 'child', role: 'user', snippet: '青abc' },
    { threadId: id, child: 'child', role: 'assistant', snippet: 'ABC青' },
  ])
})

it('counts repeated excerpts from the newest message even when the limit is reached', async () => {
  write('sessions/rollout-many.jsonl', [{ type: 'session_meta', payload: { id, cwd: dir } },
    event('青ABC oldest'), ...Array.from({ length: 105 }, () => event('青ABC')), event('青ABC newest')])
  const result = await page()
  expect(result.hits).toHaveLength(100)
  expect(result.hits[0]).toMatchObject({ snippet: '青ABC', occurrence: 98 })
  expect(result.hits.at(-1)).toMatchObject({ snippet: '青ABC newest', occurrence: 0 })
})
