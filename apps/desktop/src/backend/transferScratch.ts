import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultStateDir } from '../../../../packages/server/src/paths'
import { backendConfig } from './config'

// 不依赖系统临时盘。每次操作单独建目录，崩溃残留由桌面维护任务回收。
export async function transferScratch(kind: 'server' | 'runtime' | 'ssh-node' | 'legacy', userData = backendConfig.userData) {
  const base = join(userData || defaultStateDir(), 'transfer-cache')
  await mkdir(base, { recursive: true, mode: 0o700 })
  return mkdtemp(join(base, 'qn-' + kind + '-'))
}
