import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensure } from './ensure'

describe('ensure 启动失败', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-ensure-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const start = (source: string, timeoutMs = 20_000) => {
    const scriptPath = path.join(root, 'daemon.cjs')
    fs.writeFileSync(scriptPath, source)
    return ensure({ stateDir: path.join(root, 'state'), scriptPath, spawnProgram: process.execPath, timeoutMs })
  }

  it('daemon 异常退出时立即报告原因，不等到超时', async () => {
    await expect(start("process.stderr.write('qn-server: 监听本地 IPC 失败: 重试次数耗尽\\n');process.exitCode = 1"))
      .rejects.toThrow('daemon 启动后退出（1）：监听本地 IPC 失败: 重试次数耗尽')
    await expect(start("require('./missing-module')")).rejects.toThrow(/daemon 启动后退出（1）：.*Cannot find module/)
    await expect(start('process.exit(3)')).rejects.toThrow(/^daemon 启动后退出（3）$/)
  }, 30_000)

  it('可执行文件无法启动时报告原因', async () => {
    await expect(ensure({
      stateDir: path.join(root, 'state'), scriptPath: 'x.cjs', spawnProgram: path.join(root, 'missing.exe'), timeoutMs: 20_000,
    })).rejects.toThrow(/无法拉起 daemon: .*ENOENT/)
  }, 30_000)

  it('已有实例占用但始终连不上时，提示与启动超时不同', async () => {
    await expect(start('', 2_000)).rejects.toThrow('已有 QingCode Server 在运行，但无法连接')
    await expect(start('setTimeout(() => {}, 1500)', 800)).rejects.toThrow('daemon 启动超时')
  }, 30_000)
})
