import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createCcusageReader } from './ccusage'

it.runIf(process.platform !== 'win32')('调用已安装 ccusage 的离线逐日报表，只接受汇总字段', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-ccusage-test-'))
  const day = { date: '2026-12-01', totalTokens: 11, inputTokens: 4, outputTokens: 2, cacheReadTokens: 5, cacheCreationTokens: 0 }
  try {
    await writeFile(join(dir, 'ccusage'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.slice(0, 6).join(' ') !== 'claude daily --json --offline --no-cost --config') process.exit(1)
if (fs.readFileSync(args[6], 'utf8') !== '{}' || process.env.ANTHROPIC_API_KEY) process.exit(2)
if (process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(dir)} || process.env.CCUSAGE_TELEMETRY_DISABLED !== '1') process.exit(3)
console.log(${JSON.stringify(JSON.stringify({ daily: [{ ...day, unretained: 'ignored' }] }))})
`, { mode: 0o700 })
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`)
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-forwarded')
    await expect(createCcusageReader()('claude', dir)).resolves.toEqual({
      source: 'ccusage', readAt: expect.any(Number), daily: [day],
    })
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('合并同一来源的读取请求，隔离 Agent 和配置目录', async () => {
  const run = vi.fn().mockResolvedValue(null)
  const reader = createCcusageReader(run)
  const first = reader('codex', '/main')
  expect(reader('codex', '/main')).toBe(first)
  await first
  await reader('codex', '/main')
  await reader('codex', '/other')
  await reader('pi')
  expect(run.mock.calls).toEqual([['codex', '/main'], ['codex', '/other'], ['pi', undefined]])
})
