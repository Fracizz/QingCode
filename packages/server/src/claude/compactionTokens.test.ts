import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { withCompactionTokens } from './compactionTokens'
import { sessionMessagesToThread } from './history'

it('restores the token counts of saved compactions from the session file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qn-compaction-'))
  const file = path.join(dir, 'session.jsonl')
  const boundary = (preTokens: number, postTokens: number) =>
    ({ type: 'system', subtype: 'compact_boundary', uuid: `b-${preTokens}`, compactMetadata: { trigger: 'auto', preTokens, postTokens } })
  const summary = (uuid: string) => ({ type: 'user', uuid, isCompactSummary: true, message: { role: 'user', content: 'summary' } })
  const reply = { type: 'assistant', uuid: 'a', message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: '继续' }] } }
  const messages = [summary('s2'), reply]
  try {
    await writeFile(file, [
      // A reply that merely quotes the marker is not a boundary.
      boundary(370_000, 20_000), summary('s1'), { type: 'assistant', uuid: 'q', text: '"compact_boundary"' },
      boundary(381_518, 33_676), { type: 'attachment', uuid: 'x' }, summary('s2'), reply,
    ].map((row) => JSON.stringify(row)).join('\n') + '\n{"isCompactSummary"')
    const restored = await withCompactionTokens(messages, file)
    expect(sessionMessagesToThread({ id: 't', cwd: '/work' }, restored).items).toMatchObject([
      { type: 'contextCompaction', id: 's2', status: 'completed', tokensBefore: 381_518, tokensAfter: 33_676 },
      { type: 'agentMessage', text: '继续' },
    ])
    expect(await withCompactionTokens(messages, path.join(dir, 'missing.jsonl'))).toBe(messages)
    expect(await withCompactionTokens([reply], file)).toEqual([reply])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
