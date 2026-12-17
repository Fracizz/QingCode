import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { claudeModelVersion, recentClaudeModels } from './recentModels'

let root: string
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'qn-recent-models-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const row = (model: string, timestamp: string, type = 'assistant') =>
  JSON.stringify({ type, timestamp, message: { role: type, model, content: [] } })

function transcript(project: string, name: string, lines: string[]): void {
  const directory = path.join(root, 'projects', project)
  mkdirSync(directory, { recursive: true })
  writeFileSync(path.join(directory, name), lines.join('\n') + '\n')
}

it('每个系列取最近使用的版本，按时间从新到旧', async () => {
  transcript('a', '1.jsonl', [
    row('claude-opus-5', '2026-12-01T00:00:00Z'),
    row('claude-opus-5-5', '2026-12-10T00:00:00Z'),
    row('<synthetic>', '2026-12-16T00:00:00Z'),
  ])
  transcript('b', '2.jsonl', [
    row('claude-sonnet-5-5', '2026-12-12T00:00:00Z'),
    row('claude-opus-4-8', '2026-12-02T00:00:00Z'),
    // 正文里提到的模型和写了一半的行都不算使用记录。
    JSON.stringify({ type: 'user', timestamp: '2026-12-15T00:00:00Z', message: { content: '"model":"claude-haiku-5-5"' } }),
    row('claude-haiku-5-5', '2026-12-15T00:00:00Z', 'user'),
    row('claude-fable-5-2', '2026-12-15T00:00:00Z').slice(0, -5),
  ])
  expect(await recentClaudeModels(root)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5'])
})

it('没有会话目录时返回空列表', async () => {
  expect(await recentClaudeModels(path.join(root, 'missing'))).toEqual([])
})

it('从完整 ID 得到显示名，别名和第三方 ID 不处理', () => {
  expect(claudeModelVersion('claude-haiku-4-5-20251001')).toEqual({ family: 'haiku', displayName: 'Haiku 4.5' })
  expect(claudeModelVersion('claude-sonnet-5')?.displayName).toBe('Sonnet 5')
  expect(claudeModelVersion('opus')).toBeNull()
  expect(claudeModelVersion('us.anthropic.claude-opus-5-5')).toBeNull()
})
