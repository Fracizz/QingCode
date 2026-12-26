import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { transferScratch } from './transferScratch'

it('系统临时目录不可用时，部署和导入仍在应用数据目录下独立工作', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-storage-test-'))
  try {
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, join(root, 'missing'))
    const dirs = await Promise.all((['server', 'runtime', 'ssh-node', 'legacy', 'legacy'] as const)
      .map((kind) => transferScratch(kind, root)))
    expect(new Set(dirs).size).toBe(dirs.length)
    for (const dir of dirs) expect(dirname(dir)).toBe(join(root, 'transfer-cache'))
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
