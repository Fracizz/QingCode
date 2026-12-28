import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { cleanCcusageScratch, createCcusagePlugin, createCcusageReader, createManagedCcusageReader } from './ccusage'

it('回收超过一天的 ccusage 残留，保留新查询、其他文件和链接指向的目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-scratch-test-'))
  const run = join(root, 'run')
  const old = new Date(Date.now() - 25 * 60 * 60_000)
  const scratch = async (name: string, content?: string, fresh = false) => {
    const dir = join(run, name)
    await mkdir(dir)
    if (content !== undefined) {
      const config = join(dir, 'ccusage.json')
      await writeFile(config, content)
      if (!fresh) await utimes(config, old, old)
    }
    await utimes(dir, old, old)
    return dir
  }
  try {
    await mkdir(run)
    await scratch('qn-ccusage-ABC123', '{}')
    await scratch('qn-ccusage-bcdefg')
    const active = await mkdtemp(join(run, 'qn-ccusage-'))
    const fresh = await scratch('qn-ccusage-active', '{}', true)
    const other = await scratch('qn-ccusage-custom', '[]')
    const mixed = await scratch('qn-ccusage-mixed1', '{}')
    await writeFile(join(mixed, 'keep'), 'keep')
    await utimes(mixed, old, old)
    const outside = await scratch('../outside', '{}')
    await symlink(outside, join(run, 'qn-ccusage-linked'), 'junction')
    await cleanCcusageScratch(run)
    await cleanCcusageScratch(run)
    const remaining = await readdir(run)
    expect(remaining).not.toContain('qn-ccusage-ABC123')
    expect(remaining).not.toContain('qn-ccusage-bcdefg')
    expect(await readdir(active)).toEqual([])
    for (const dir of [fresh, other, mixed, outside]) expect(await readdir(dir)).toContain('ccusage.json')
    expect(await readFile(join(run, 'qn-ccusage-linked', 'ccusage.json'), 'utf8')).toBe('{}')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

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
if (args.slice(7).join(' ') !== '--timezone Asia/Shanghai') process.exit(4)
if (require('node:os').tmpdir() !== require('node:path').dirname(args[6])) process.exit(5)
console.log(${JSON.stringify(JSON.stringify({ daily: [{ ...day, unretained: 'ignored' }] }))})
`, { mode: 0o700 })
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`)
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-forwarded')
    await expect(createManagedCcusageReader(createCcusagePlugin(dir), dir)('claude', dir, false, 'Asia/Shanghai')).resolves.toEqual({
      source: 'ccusage', readAt: expect.any(Number), daily: [day], timeZone: 'Asia/Shanghai',
    })
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('合并同一来源的读取请求，隔离 Agent、配置目录和统计时区', async () => {
  const run = vi.fn().mockResolvedValue(null)
  const reader = createCcusageReader(run)
  const first = reader('codex', '/main')
  expect(reader('codex', '/main')).toBe(first)
  await first
  await reader('codex', '/main')
  await reader('codex', '/other')
  await reader('pi')
  await reader('codex', '/main', false, 'Asia/Shanghai')
  await reader('codex', '/main', false, 'Asia/Shanghai')
  expect(run.mock.calls).toEqual([
    ['codex', '/main', undefined], ['codex', '/other', undefined], ['pi', undefined, undefined], ['codex', '/main', 'Asia/Shanghai'],
  ])
})

it.runIf(process.platform !== 'win32')('手动刷新立即发现装入 PATH 的 ccusage，并重读取已缓存的报表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-ccusage-refresh-'))
  const reader = createManagedCcusageReader(createCcusagePlugin(dir), dir)
  const install = (tokens: number) => writeFile(join(dir, 'ccusage'), `#!${process.execPath}
console.log(JSON.stringify({ daily: [
  { date: '2026-12-01', totalTokens: ${tokens}, inputTokens: ${tokens}, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
] }))
`, { mode: 0o700 })
  try {
    vi.stubEnv('PATH', dir)
    await expect(reader('codex')).resolves.toBeNull()
    await install(12)
    await expect(reader('codex')).resolves.toBeNull()
    const refresh = reader('codex', undefined, true)
    expect(reader('codex', undefined, true)).toBe(refresh)
    expect(reader('codex')).toBe(refresh)
    await expect(refresh).resolves.toMatchObject({ daily: [{ totalTokens: 12 }] })
    await install(13)
    await expect(reader('codex')).resolves.toMatchObject({ daily: [{ totalTokens: 12 }] })
    await expect(reader('codex', undefined, true)).resolves.toMatchObject({ daily: [{ totalTokens: 13 }] })
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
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
    // 即便系统临时目录不可用，托管版和 PATH 版仍应完成查询并清理空配置。
    vi.stubEnv('TMPDIR', join(dir, 'missing'))
    const read = createManagedCcusageReader(plugin, dir)
    await expect(read('pi')).resolves.toMatchObject({ daily: [{ totalTokens: 12 }] })
    await expect(plugin.remove()).resolves.toMatchObject({ source: 'system', version: '20.0.0' })
    await expect(read('pi', undefined, true)).resolves.toMatchObject({ daily: [{ totalTokens: 10 }] })
    expect((await readdir(dir)).filter((name) => name.startsWith('qn-ccusage-'))).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})
