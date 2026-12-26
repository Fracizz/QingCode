import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Logger, redact } from './log'

describe('Agent 诊断日志脱敏', () => {
  it.each([
    ['CLAUDE_CODE_OAUTH_TOKEN=synthetic-marker', 'CLAUDE_CODE_OAUTH_TOKEN=[redacted]'],
    ['{"access_token":"synthetic-marker","status":401}', '{"access_token":"[redacted]","status":401}'],
    ['{"refreshToken":"escaped\\"synthetic-marker"}', '{"refreshToken":"[redacted]"}'],
    ['private key: synthetic-marker', 'private key: [redacted]'],
    ['Authorization: Bearer synthetic-marker', 'Authorization: [redacted]'],
    ['Bearer synthetic-marker', 'Bearer [redacted]'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-marker\n-----END OPENSSH PRIVATE KEY-----', '[redacted]'],
    ['stderr: ordinary diagnostic', 'stderr: ordinary diagnostic'],
  ])('清理凭据格式 %s', (source, expected) => {
    expect(redact(source)).toBe(expected)
    expect(redact(expected)).toBe(expected)
  })
})

describe('日志保留', () => {
  let directory: string
  let file: string

  beforeEach(() => {
    directory = fs.mkdtempSync(join(tmpdir(), 'qn-log-'))
    fs.mkdirSync(join(directory, 'run'))
    file = join(directory, 'run', 'daemon.log')
  })

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  it('启动时删除过期日志，接管旧版备份且保留其他进程的日志', () => {
    const expired = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    for (const path of [file, `${file}.1`, join(directory, 'run', 'desktop.log')]) {
      fs.writeFileSync(path, 'old')
      fs.utimesSync(path, expired, expired)
    }
    const logger = new Logger(file)
    logger.startMaintenance()()
    expect(fs.readdirSync(join(directory, 'run'))).toEqual(['desktop.log'])
    logger.info('new')
    expect(fs.readFileSync(file, 'utf8')).toContain(' INFO new')
  })

  it('共享本机日志保留设置，未设置时保留 30 个 UTC 日', () => {
    const date = new Date(Date.now() - 12 * 86_400_000)
    fs.writeFileSync(file, 'saved')
    fs.utimesSync(file, date, date)
    const logger = new Logger(file)
    logger.startMaintenance()()
    expect(fs.existsSync(file)).toBe(true)
    fs.writeFileSync(join(directory, 'storage-policy.json'), JSON.stringify({ logDays: 7, downloadDays: 7, limitMiB: 1024 }))
    logger.startMaintenance()()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('按天滚动并在追加前腾出空间，保留最新记录', () => {
    const maxBytes = 1700
    const logger = new Logger(file, maxBytes)
    logger.info('yesterday')
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
    fs.utimesSync(file, yesterday, yesterday)
    logger.info('today')
    expect(fs.readFileSync(file, 'utf8')).not.toContain('yesterday')
    expect(fs.readdirSync(join(directory, 'run'))).toHaveLength(2)

    for (let index = 0; index < 5; index++) logger.info(`entry-${index} ${'密'.repeat(200)}`)
    const files = fs.readdirSync(join(directory, 'run')).map((name) => join(directory, 'run', name))
    const contents = files.map((path) => fs.readFileSync(path, 'utf8')).join('')
    expect(files.reduce((bytes, path) => bytes + fs.statSync(path).size, 0)).toBeLessThanOrEqual(maxBytes)
    expect(contents).toContain('entry-4')
    expect(contents).not.toContain('yesterday')
    expect(contents).not.toContain('entry-0')
  })

  it('落盘前脱敏并转义换行', () => {
    new Logger(file).warn('password=synthetic-marker\nsecond line')
    const line = fs.readFileSync(file, 'utf8')
    expect(line).toMatch(/ WARN password=\[redacted\]\\nsecond line\n$/)
  })
})
