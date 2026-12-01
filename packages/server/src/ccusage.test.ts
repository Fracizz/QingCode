import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createCcusagePlugin, createCcusageReader, createManagedCcusageReader } from './ccusage'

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

it.runIf(process.platform !== 'win32')('使用已自检的托管 ccusage，移除后回落到系统版本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-ccusage-plugin-'))
  const executable = (version: string, tokens: number) => `#!${process.execPath}
if (process.env.CCUSAGE_TELEMETRY_DISABLED !== '1' || process.env.ANTHROPIC_API_KEY) process.exit(1)
if (process.argv.includes('--version')) console.log('ccusage ${version}')
else if (process.argv.slice(2, 7).join(' ') === 'pi daily --json --offline --no-cost') console.log(JSON.stringify({ daily: [
  { date: '2026-12-01', totalTokens: ${tokens}, inputTokens: ${tokens}, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
] }))
else process.exit(2)
`
  try {
    await writeFile(join(dir, 'ccusage'), executable('20.0.0', 10), { mode: 0o700 })
    vi.stubEnv('PATH', dir)
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-forwarded')
    const plugin = createCcusagePlugin(dir)
    const binary = Buffer.from(executable('20.1.2', 12))
    const info = {
      platform: `${process.platform}-${process.arch}`, version: '20.1.2',
      sha256: createHash('sha256').update(binary).digest('hex'),
    }
    await expect(plugin.status()).resolves.toMatchObject({ source: 'system', version: '20.0.0' })
    await expect(plugin.install(info, binary.toString('base64'))).resolves.toMatchObject({ source: 'managed', installed: info })
    await expect(createManagedCcusageReader(plugin)('pi')).resolves.toMatchObject({ daily: [{ totalTokens: 12 }] })
    await expect(plugin.remove()).resolves.toMatchObject({ source: 'system', version: '20.0.0' })
    await expect(createManagedCcusageReader(plugin)('pi')).resolves.toMatchObject({ daily: [{ totalTokens: 10 }] })
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})
