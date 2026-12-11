import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createTerminalVersionProbe } from './agentVersion'

describe('Claude CLI 版本探测', () => {
  it('按路径缓存，失败不缓存，找不到文件返回未知', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-ver-'))
    const file = path.join(dir, 'claude')
    fs.writeFileSync(file, '')
    const calls: string[] = []
    let answer = 'unknown'
    const probe = createTerminalVersionProbe(async (spec) => {
      calls.push(spec.command)
      return answer
    })
    try {
      expect(await probe(null)).toBeUndefined()
      expect(await probe(path.join(dir, 'missing'))).toBeUndefined()
      expect(await probe(file)).toBeUndefined()
      await Promise.resolve()
      answer = '2.1.337'
      expect(await probe(file)).toBe('2.1.337')
      expect(await probe(file)).toBe('2.1.337')
      expect(calls).toEqual([file, file])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
