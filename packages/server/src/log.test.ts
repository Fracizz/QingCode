import { describe, expect, it } from 'vitest'
import { redact } from './log'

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
